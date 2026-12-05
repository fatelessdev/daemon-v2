import { ToolExecutionErrorType } from '@factory/common/session';
import {
  formatToolSearchKeywordLoadedMessage,
  formatToolSearchLoadedEntry,
  formatToolSearchLoadedMessage,
  formatToolSearchScriptLoadedMessage,
  toolSearchEcho,
  ToolSearchParams,
} from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

import { catalogSpellingFor } from '@/agent/deferredTools';
import type { CatalogSpelling, CatalogToolDescriptor } from '@/agent/types';
import { getToolExecutionSurfacePolicy } from '@/repl/settings';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import {
  getDeferredToolsService,
  sessionKeyOf,
} from '@/services/deferredTools/DeferredToolsService';
import { getSessionService } from '@/services/SessionService';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { isToolNameAvailableOnExecutionSurface } from '@/utils/toolAvailability';
import { ToolExecutionSurface } from '@/utils/toolAvailability/enums';
import type { ToolExecutionSurfacePolicy } from '@/utils/toolAvailability/types';

const MAX_TOOL_SUGGESTIONS = 3;
const MAX_KEYWORD_RESULTS = 5;
interface ToolSearchRegistryState {
  toolsBySessionId: Map<string, CatalogToolDescriptor[]>;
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
 * names, or `null` when the query does not match the select grammar.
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
 * Lower-cased words of a tool name or of the searched part of a listed
 * entry, MCP server or connector included; camelCase and snake/kebab
 * boundaries both split, so `WebSearch` and `web_search` yield the same
 * words.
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

/** The one query shape behind keyword search and not-found suggestions. */
interface ToolNameQuery {
  words: readonly string[];
  tokens: ReadonlySet<string>;
  /** One expansion group per required word; a match needs a token from each. */
  required: ReadonlyArray<readonly string[]>;
}

/**
 * Each whitespace-separated term goes through `searchText`, the cut every
 * entry is scored after, then splits into words like a tool name, so a query
 * only asks for words a name can hold: `web search` asks for the same words
 * as `WebSearch`, and a term spelled as a whole entry for that entry's words.
 * A term the cut leaves wordless (`tools.`, `tools.mcp.*`) keeps its own
 * words, so a required term never asks for nothing. A leading "+" marks a
 * term whose every word must appear in a matched name.
 */
function parseToolNameQuery(
  query: string,
  searchText: CatalogSpelling['searchText']
): ToolNameQuery {
  const words = new Set<string>();
  const tokens = new Set<string>();
  const required: string[][] = [];
  for (const rawTerm of query.split(/\s+/)) {
    const isRequired = rawTerm.startsWith('+');
    const term = isRequired ? rawTerm.slice(1) : rawTerm;
    const cut = splitNameWords(searchText(term));
    for (const word of cut.length > 0 ? cut : splitNameWords(term)) {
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

interface ToolSearchMatch {
  descriptor: CatalogToolDescriptor;
  /** The tool as reported to the model: its entry, with any other spelling it was requested under. */
  entry: string;
}

/**
 * Listed tools sharing a word with the query, best match first: by score,
 * then by literal overlap, then by entry. A tool is scored on the part of
 * its entry the spelling searches, so a namespace root every entry carries
 * is never a matching word.
 */
function rankByNameTokens(
  listed: ReadonlyMap<CatalogToolDescriptor, string>,
  spelling: CatalogSpelling,
  rawQuery: string
): Array<ToolSearchMatch & ToolNameMatch> {
  const query = parseToolNameQuery(rawQuery, spelling.searchText);
  return [...listed]
    .map(([descriptor, entry]) => ({
      descriptor,
      entry,
      ...scoreToolNameMatch(query, spelling.searchText(entry)),
    }))
    .filter((match) => match.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.literal - a.literal ||
        a.entry.localeCompare(b.entry)
    );
}

/**
 * The tools a keyword query loads: every listed tool tied at the best match
 * tier, capped at `maxResults`. A precise query therefore loads the tool it
 * names and nothing that merely shares a word with it; a one-word query
 * still ties across every entry built around that word.
 */
function bestNameMatches(
  listed: ReadonlyMap<CatalogToolDescriptor, string>,
  spelling: CatalogSpelling,
  query: string,
  maxResults: number
): ToolSearchMatch[] {
  const ranked = rankByNameTokens(listed, spelling, query);
  const best = ranked[0];
  if (!best) {
    return [];
  }
  return ranked
    .filter(
      (match) => match.score === best.score && match.literal === best.literal
    )
    .slice(0, maxResults)
    .map(({ descriptor, entry }) => ({ descriptor, entry }));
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

/**
 * The answer for names no listed tool spells, with the closest of the
 * entries `spelling` lists as `listed`.
 */
export function formatToolNotFoundMessage(
  names: string[],
  listed: ReadonlyMap<CatalogToolDescriptor, string>,
  spelling: CatalogSpelling
): string {
  const echoes = names.map(toolSearchEcho);
  const suggestionLines = echoes.flatMap((name) => {
    const suggestions = rankByNameTokens(listed, spelling, name)
      .slice(0, MAX_TOOL_SUGGESTIONS)
      .map((match) => match.entry);
    if (suggestions.length === 0) {
      return [];
    }
    return [
      echoes.length === 1
        ? `Available exact tool ${spelling.wording.many} include: ${suggestions.join(', ')}.`
        : `Available exact tool ${spelling.wording.many} for ${name} include: ${suggestions.join(', ')}.`,
    ];
  });
  return formatNotFoundMessage(echoes.join(', '), suggestionLines);
}

/**
 * The listed tool a `select:` entry names: the one whose entry it spells
 * exactly, else the one whose entry it spells case-folded when exactly one
 * does, else the one whose entry its alias spells that way. Two MCP servers
 * can differ only by case, so a folded spelling two entries share resolves
 * to neither rather than to whichever registered first.
 */
export function resolveToolSearchSelection<Tool>(
  listed: ReadonlyMap<Tool, string>,
  requested: string
): Tool | undefined {
  const fold = (text: string) => text.trim().toLowerCase();
  const tools = [...listed];
  const exact = tools.find(([, entry]) => entry === requested);
  if (exact) {
    return exact[0];
  }
  const onlyFolded = (spelling: string) => {
    const matches = tools.filter(([, entry]) => fold(entry) === fold(spelling));
    return matches.length === 1 ? matches[0][0] : undefined;
  };
  const folded = fold(requested);
  return (
    onlyFolded(folded) ??
    (Object.hasOwn(TOOL_NAME_ALIASES, folded)
      ? onlyFolded(TOOL_NAME_ALIASES[folded])
      : undefined)
  );
}

/**
 * Call this at each LLM request to keep the executor's view of available tools current.
 */
export function setDeferredToolsForSearch(
  sessionId: string | null | undefined,
  tools: CatalogToolDescriptor[]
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
): CatalogToolDescriptor[] {
  return (
    getToolSearchRegistryState().toolsBySessionId.get(
      sessionKeyOf(sessionId)
    ) ?? []
  );
}

export function resetDeferredToolsForSearch(): void {
  getToolSearchRegistryState().toolsBySessionId.clear();
}

type ToolSearchSessionId = CliClientToolDependencies['sessionId'];

interface ResolvedToolSearchEntries {
  loaded: string[];
  loadedInScript: string[];
  available: string[];
  scriptBound: string[];
}

/**
 * Sort matched tools by what the model should do next: a deferred tool not
 * yet loaded is loaded here; everything else is already callable, directly or
 * inside Script depending on the execution mode. The loads are made before
 * anything is returned, in match order: a record append that throws fails
 * the search, so no answer says "Loaded" for a tool this runtime does not
 * hold.
 */
function resolveToolSearchEntries(
  sessionId: ToolSearchSessionId,
  matches: readonly ToolSearchMatch[],
  policy: ToolExecutionSurfacePolicy
): ResolvedToolSearchEntries {
  const service = getDeferredToolsService();
  const resolved: ResolvedToolSearchEntries = {
    loaded: [],
    loadedInScript: [],
    available: [],
    scriptBound: [],
  };
  const toLoad = new Set<string>();
  for (const { descriptor, entry } of matches) {
    const directlyCallable = isToolNameAvailableOnExecutionSurface({
      toolName: descriptor.spec.name,
      surface: ToolExecutionSurface.Direct,
      policy,
    });
    if (
      !descriptor.deferred ||
      service.isLoaded(sessionId, descriptor.selector) ||
      toLoad.has(descriptor.selector)
    ) {
      (directlyCallable ? resolved.available : resolved.scriptBound).push(
        entry
      );
      continue;
    }
    toLoad.add(descriptor.selector);
    (directlyCallable ? resolved.loaded : resolved.loadedInScript).push(entry);
  }
  getSessionService().loadDeferredTools(sessionId, [...toLoad]);
  return resolved;
}

/**
 * The lines of an answer, for a `select:` or, with `query`, a keyword
 * search. A tool called by name is reported in the loaded line the provider
 * request shapers read; a tool a Script calls at its path has a sentence of
 * its own, which they do not.
 */
function formatResolvedEntries(
  resolved: ResolvedToolSearchEntries,
  query?: string
): string[] {
  const parts: string[] = [];
  if (resolved.loaded.length > 0) {
    parts.push(
      query === undefined
        ? formatToolSearchLoadedMessage(resolved.loaded)
        : formatToolSearchKeywordLoadedMessage(query, resolved.loaded)
    );
  }
  if (resolved.loadedInScript.length > 0) {
    parts.push(
      formatToolSearchScriptLoadedMessage(resolved.loadedInScript, query)
    );
  }
  if (resolved.available.length > 0) {
    parts.push(
      `Available ${resolved.available.length} tool(s): ${resolved.available.join(', ')}. Call them directly; ToolSearch only loads tools missing from your list.`
    );
  }
  if (resolved.scriptBound.length > 0) {
    parts.push(
      `Available inside Script ${resolved.scriptBound.length} tool(s): ${resolved.scriptBound.join(', ')}. Call them at these paths inside Script; ToolSearch only loads tools that are not loaded yet.`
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
    const policy = getToolExecutionSurfacePolicy();
    const spelling = catalogSpellingFor(policy);
    const { one, many } = spelling.wording;

    if (!query) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: `query is required. Use format: "select:<${one}>[,<${one}>...]"`,
        userError: 'Invalid ToolSearch query',
      };
      return;
    }

    const sessionId = dependencies.sessionId;
    const listed = spelling.entries(getDeferredToolsForSearch(sessionId));
    const requestedNames = parseToolSearchSelectNames(query);
    if (requestedNames === null) {
      const matches = bestNameMatches(
        listed,
        spelling,
        query,
        parameters.max_results ?? MAX_KEYWORD_RESULTS
      );
      yield matches.length === 0
        ? notFoundResult(formatNotFoundMessage(`"${toolSearchEcho(query)}"`))
        : {
            type: DraftToolFeedbackType.Result,
            isError: false,
            value: formatResolvedEntries(
              resolveToolSearchEntries(sessionId, matches, policy),
              query
            ).join('\n\n'),
          };
      return;
    }

    if (requestedNames.length === 0) {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.InvalidParameterLLMError,
        llmError: `No tool ${many} provided after "select:"`,
        userError: 'No tool names in query',
      };
      return;
    }

    const matches: ToolSearchMatch[] = [];
    const notFound: string[] = [];
    for (const name of requestedNames) {
      const descriptor = resolveToolSearchSelection(listed, name);
      const entry = descriptor && listed.get(descriptor);
      if (descriptor && entry !== undefined) {
        matches.push({
          descriptor,
          entry: formatToolSearchLoadedEntry(name, entry),
        });
      } else {
        notFound.push(name);
      }
    }

    const parts = formatResolvedEntries(
      resolveToolSearchEntries(sessionId, matches, policy)
    );
    if (notFound.length > 0) {
      parts.push(formatToolNotFoundMessage(notFound, listed, spelling));
    }
    const value = parts.join('\n\n');
    yield matches.length === 0
      ? notFoundResult(value)
      : { type: DraftToolFeedbackType.Result, isError: false, value };
  }
}
