import { FileEditToolProfile } from '@factory/common/settings';
import {
  applyPatchCliTool,
  askUserTool,
  createCliTool,
  editCliTool,
  executeCliTool,
  exitSpecModeTool,
  fetchUrlTool,
  generateDroidCliTool,
  globSearchCliTool,
  grepSearchCliTool,
  lsCliTool,
  readCliTool,
  scriptCliTool,
  skillTool,
  slackArchiveCodeChannelTool,
  slackCreateOrUpdateCodeChannelTool,
  slackListChannelsTool,
  slackPostFileTool,
  slackPostMessageTool,
  taskCliTool,
  todoWriteTool,
  waitForScriptCliTool,
  webSearchTool,
} from '@factory/droid-core/tools/definitions';
import { ReasoningEffort as LlmReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { logWarn } from '@factory/logging';
import {
  isLatestModelAlias,
  isRouterModel,
  resolveFileEditToolProfile,
  resolveLatestModelAlias,
  resolveModelId,
} from '@factory/utils/llm';
import { findCustomModel } from '@factory/utils/models';

import { getReadOnlyModeToolIds } from '@/exec/tool-groups';
import {
  formatMcpSelector,
  isMcpSelector,
  parseMcpToolSelector,
  selectMcpTools,
} from '@/mcp/utils';
import { getTuiModelConfig } from '@/models/config';
import { DroidConfig } from '@/services/droids/types';
import { getSettingsService } from '@/services/SettingsService';
import { getTUIToolRegistry } from '@/tools/registry';

import type {
  DroidMetadata,
  DroidModel,
  DroidToolConfig,
  DroidValidationResult,
} from '@factory/common/settings';
import type { FactoryTool } from '@factory/droid-core/tools/types';
import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

interface DroidToolSelectionOptions {
  tools?: DroidToolConfig;
  model?: DroidModel;
  mcpServers?: string[];
}

interface DroidToolNormalization {
  resolved: string[];
  selected: string[];
  persisted: DroidToolConfig | undefined;
  errors: string[];
  warnings: string[];
}

const toolId = (definition: { llmId?: string; id: string }): string =>
  definition.llmId || definition.id;

const TOOL_IDS = {
  Read: toolId(readCliTool),
  Grep: toolId(grepSearchCliTool),
  Glob: toolId(globSearchCliTool),
  Ls: toolId(lsCliTool),
  Create: toolId(createCliTool),
  Edit: toolId(editCliTool),
  Execute: toolId(executeCliTool),
  AskUser: toolId(askUserTool),
  WebSearch: toolId(webSearchTool),
  FetchUrl: toolId(fetchUrlTool),
  ApplyPatch: toolId(applyPatchCliTool),
  TodoWrite: toolId(todoWriteTool),
  Skill: toolId(skillTool),
  Script: toolId(scriptCliTool),
  WaitForScript: toolId(waitForScriptCliTool),
  ExitSpecMode: toolId(exitSpecModeTool),
  GenerateDroid: toolId(generateDroidCliTool),
  Task: toolId(taskCliTool),
  slackPostFile: toolId(slackPostFileTool),
  slackPostMessage: toolId(slackPostMessageTool),
  slackCreateOrUpdateCodeChannel: toolId(slackCreateOrUpdateCodeChannelTool),
  slackArchiveCodeChannel: toolId(slackArchiveCodeChannelTool),
  slackListChannels: toolId(slackListChannelsTool),
} as const;

// Tool names droid configs may still use. The Slack tools used their registry
// ids as model-facing names before taking PascalCase llmIds, so configs written
// then name the ids; resolving them here keeps those configs valid.
// A `Map`, not an object literal: a droid config can name any string, and on
// an object literal `constructor` or `toString` would resolve to an
// `Object.prototype` member instead of to no alias.
const LEGACY_TOOL_ALIASES: ReadonlyMap<string, string> = new Map([
  ['MultiEdit', TOOL_IDS.Edit],
  ...[
    slackPostFileTool,
    slackPostMessageTool,
    slackCreateOrUpdateCodeChannelTool,
    slackArchiveCodeChannelTool,
    slackListChannelsTool,
  ]
    .filter((tool) => tool.llmId && tool.llmId !== tool.id)
    .map((tool): [string, string] => [tool.id, toolId(tool)]),
]);

// Script and WaitForScript are the execution-surface carrier, owned by the
// session's toolExecutionMode rather than by a droid's allowlist: the allowlist
// still bounds every nested binding, while a direct-only session withholds the
// carrier itself. Denying them here would leave a Script-only child with no way
// to reach its permitted tools.
const HIDDEN_TOOL_IDS = new Set<string>([
  TOOL_IDS.TodoWrite,
  TOOL_IDS.Skill,
  TOOL_IDS.Script,
  TOOL_IDS.WaitForScript,
]);
const FORBIDDEN_TOOL_IDS = new Set<string>([
  TOOL_IDS.ExitSpecMode,
  TOOL_IDS.GenerateDroid,
]);
const USER_VISIBLE_TOOL_IDS = [
  TOOL_IDS.Read,
  TOOL_IDS.Ls,
  TOOL_IDS.Grep,
  TOOL_IDS.Glob,
  TOOL_IDS.Create,
  TOOL_IDS.Edit,
  TOOL_IDS.Execute,
  TOOL_IDS.AskUser,
  TOOL_IDS.WebSearch,
  TOOL_IDS.FetchUrl,
  TOOL_IDS.Task,
];
/**
 * Get built-in tool names from the registry. Read live, never cached: the
 * registry gains and loses tools during a session (feature-gated, connector,
 * Task), and a Task launch refuses a droid naming a tool this list lacks.
 */
function getBuiltInTools(): string[] {
  const unique = new Set<string>();
  for (const tool of getTUIToolRegistry().getAllTools()) {
    const id = tool.llmId || tool.id;
    if (FORBIDDEN_TOOL_IDS.has(id) || tool.isMcpTool) {
      continue;
    }
    unique.add(id);
  }
  return Array.from(unique);
}

/**
 * The name a droid's `tools` list gives `tool`. An MCP tool's llmId is
 * allocated against every other connected tool, so it moves when another
 * server joins or leaves; a droid names the server/tool pair instead, by its
 * exact `mcp:<server>/<tool>` identity.
 */
export function droidToolName(tool: FactoryTool): string {
  return tool.mcpIdentity
    ? formatMcpSelector(tool.mcpIdentity.serverName, tool.mcpIdentity.toolName)
    : tool.llmId || tool.id;
}

/**
 * Get the tools configured MCP servers serve, from the registry.
 */
function getMcpServerTools(): FactoryTool[] {
  return getTUIToolRegistry()
    .getAllTools()
    .filter((tool) => tool.mcpIdentity);
}

function getMcpTools(): string[] {
  return getMcpServerTools().map(droidToolName);
}

function getMcpToolsForServers(serverNames: string[]): string[] {
  return selectMcpTools(
    getMcpServerTools(),
    serverNames.map((serverName) => ({ serverName }))
  ).map(droidToolName);
}

/**
 * Get every tool name a droid can name: built-in tools plus MCP server tools.
 * The editor's tools are in neither list: they speak the MCP protocol but no
 * configured server serves them, and they exist only while an editor is
 * attached, so a droid naming one would be valid or not depending on the
 * attach.
 */
function getAvailableTools(): string[] {
  return [...getBuiltInTools(), ...getMcpTools()];
}

/**
 * Tool categories for predefined tool configurations
 */
function getToolCategories(): ReadonlyMap<string, string[]> {
  const allTools = getAvailableTools();

  // Define tool categories based on the UI requirements
  const readOnlyTools = [
    TOOL_IDS.Read,
    TOOL_IDS.Grep,
    TOOL_IDS.Glob,
    TOOL_IDS.Ls,
  ];
  const editTools = [TOOL_IDS.Edit, TOOL_IDS.Create, TOOL_IDS.ApplyPatch];
  const executeTools = [TOOL_IDS.Execute];
  const webTools = [TOOL_IDS.WebSearch, TOOL_IDS.FetchUrl];

  // Keyed by the droid's own `tools` string, so a `Map` for the same reason
  // as LEGACY_TOOL_ALIASES.
  return new Map([
    // Individual categories
    ['read-only', allTools.filter((t) => readOnlyTools.includes(t))],
    ['edit', allTools.filter((t) => editTools.includes(t))],
    ['execute', allTools.filter((t) => executeTools.includes(t))],
    ['execution', allTools.filter((t) => executeTools.includes(t))], // Keep for backwards compatibility
    ['web', allTools.filter((t) => webTools.includes(t))],
    ['mcp', []], // MCP tools are dynamically registered
  ]);
}

/**
 * Validator for droid configurations
 */
export class DroidValidator {
  /**
   * Validate a complete droid configuration.
   *
   * @param config - The droid configuration to validate
   * @param availableModels - Every model the caller accepts, built-in and custom
   */
  static validate(
    config: DroidConfig,
    availableModels: string[]
  ): DroidValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Validate metadata
    const metadataValidation = this.validateMetadata(
      config.metadata,
      availableModels
    );
    errors.push(...metadataValidation.errors);
    warnings.push(...metadataValidation.warnings);

    // Validate system prompt
    const promptValidation = this.validateSystemPrompt(config.systemPrompt);
    errors.push(...promptValidation.errors);
    warnings.push(...promptValidation.warnings);

    // Validate file path
    if (!config.filePath) {
      errors.push('File path is required');
    }

    // Validate location
    if (!['project', 'personal'].includes(config.location)) {
      errors.push(`Invalid location: ${config.location}`);
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Validate droid metadata.
   *
   * @param metadata - The droid metadata to validate
   * @param availableModels - Every model the caller accepts, built-in and custom
   */
  static validateMetadata(
    metadata: DroidMetadata,
    availableModels: string[]
  ): DroidValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    const effectiveModel: DroidModel =
      this.resolveLatestModel(metadata.model, availableModels) ??
      metadata.model ??
      'inherit';

    // Validate name (required)
    if (!metadata.name) {
      errors.push('Droid name is required');
    } else if (!this.isValidName(metadata.name)) {
      errors.push(
        'Droid name must be alphanumeric with hyphens or underscores only'
      );
    }

    // Validate description (optional but recommended)
    if (!metadata.description) {
      warnings.push(
        'Consider adding a description to help users understand when to use this droid'
      );
    } else if (metadata.description.length > 500) {
      warnings.push(
        'Description is very long (>500 chars). Consider being more concise'
      );
    }

    const modelValidation = this.validateModel(metadata.model, availableModels);
    errors.push(...modelValidation.errors);

    // Validate reasoning effort compatibility
    if (metadata.reasoningEffort !== undefined) {
      if (effectiveModel === 'inherit') {
        warnings.push(
          'Reasoning effort is ignored when inheriting the parent model'
        );
      } else if (
        !this.validateReasoningEffort(effectiveModel, metadata.reasoningEffort)
      ) {
        errors.push(
          `Reasoning effort "${metadata.reasoningEffort}" is not supported by model ${effectiveModel}`
        );
      }
    }

    // Validate tools
    const toolsValidation = this.validateTools(metadata.tools, effectiveModel);
    errors.push(...toolsValidation.errors);
    warnings.push(...toolsValidation.warnings);

    for (const error of errors) {
      logWarn('Droid validation error', { error });
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Validate system prompt
   */
  static validateSystemPrompt(systemPrompt: string): DroidValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!systemPrompt || systemPrompt.trim().length === 0) {
      errors.push('System prompt cannot be empty');
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
    };
  }

  /**
   * Validate tools configuration
   */
  static validateTools(
    tools?: DroidToolConfig,
    model?: DroidModel
  ): DroidValidationResult {
    const normalization = this.normalizeTools(tools, model);

    if (tools && normalization.selected.length === 0) {
      normalization.errors.push(
        'Tools selection must include at least one valid tool'
      );
    }

    return {
      valid: normalization.errors.length === 0,
      errors: normalization.errors,
      warnings: normalization.warnings,
    };
  }

  /**
   * `persisted` is the `tools` value a droid is saved with. A per-tool list
   * is saved as `resolved`, hidden tools included: an older CLI that cannot
   * resolve an entry, such as an `mcp:` selector or a disconnected server's
   * tool, would otherwise find no selected tool and edit the droid as having
   * every tool. Omitted tools and a policy or category name are saved as
   * given.
   */
  static normalizeTools(
    tools?: DroidToolConfig,
    model?: DroidModel
  ): DroidToolNormalization {
    const errors: string[] = [];
    const warnings: string[] = [];
    const available = getAvailableTools();
    const availableSet = new Set(available);
    // Each name an entry can give a tool, mapped to the name the droid saves
    // it under. An MCP tool is also named by its current llmId, the name its
    // model sees; normalization keeps its identity instead.
    const namedBy = new Map<string, string>([
      ...getBuiltInTools().map((name): [string, string] => [name, name]),
      ...getMcpServerTools().flatMap((tool): [string, string][] => {
        const name = droidToolName(tool);
        return [
          [tool.llmId || tool.id, name],
          [name, name],
        ];
      }),
    ]);
    // A saved identity names one pair and is read back exactly: the selection
    // grammar folds a server's case when no live server spells it, so it would
    // read `mcp:QA/x` as `qa/x` once `QA` leaves. A whole-server
    // `mcp:<server>` names no one tool; `mcpServers` grants a server.
    const nameOf = (value: string): string | undefined => {
      if (!isMcpSelector(value)) {
        return namedBy.get(value);
      }
      const selector = parseMcpToolSelector(value);
      return selector
        ? namedBy.get(formatMcpSelector(selector.serverName, selector.toolName))
        : undefined;
    };

    let requested: string[] = [];
    let savedAsGiven = false;

    if (tools === undefined) {
      warnings.push('No tools specified. Droid will have access to all tools');
      requested = [...available];
      savedAsGiven = true;
    } else if (typeof tools === 'string') {
      if (tools.includes(',')) {
        requested = tools
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
      } else if (tools === 'all') {
        errors.push(
          'The special value "all" is no longer supported. Omit the tools field to allow every tool.'
        );
      } else if (this.usesReadOnlyPolicy(tools)) {
        savedAsGiven = true;
        const readOnlyToolIds = getReadOnlyModeToolIds();
        // The registry also holds tools no droid can name, such as an
        // attached editor's; the policy grants only the ones a droid can.
        requested = getTUIToolRegistry()
          .getAllTools()
          .filter((tool) => readOnlyToolIds.has(tool.id))
          .map(droidToolName)
          .filter((name) => availableSet.has(name));
      } else {
        const category = getToolCategories().get(tools);
        if (category) {
          requested = [...category];
          savedAsGiven = true;
        } else {
          requested = [tools];
        }
      }
    } else if (Array.isArray(tools)) {
      requested = [];
      for (const entry of tools) {
        if (typeof entry !== 'string') {
          errors.push('Tool array must contain only strings');
          continue;
        }
        requested.push(entry);
      }
    } else {
      errors.push('Tools must be a string (category) or array of tool names');
    }

    const normalized: string[] = [];
    const seen = new Set<string>();
    const invalidTools = new Set<string>();

    for (const raw of requested) {
      const value = raw.trim();
      if (!value) {
        continue;
      }

      const alias = LEGACY_TOOL_ALIASES.get(value);
      const effectiveValue = alias ?? value;

      if (alias !== undefined) {
        warnings.push(
          `Tool ${value} is deprecated and will be replaced with ${effectiveValue}.`
        );
      }

      if (FORBIDDEN_TOOL_IDS.has(effectiveValue)) {
        errors.push(`Tool ${effectiveValue} cannot be enabled.`);
        continue;
      }

      const name = nameOf(effectiveValue);
      if (name === undefined) {
        invalidTools.add(effectiveValue);
        continue;
      }

      if (seen.has(name)) {
        warnings.push(`Duplicate tool specified: ${name}`);
        continue;
      }

      seen.add(name);
      normalized.push(name);
    }

    if (invalidTools.size > 0) {
      errors.push(
        `Invalid tools: ${Array.from(invalidTools).join(', ')}. Available tools: ${available.join(', ')}`
      );
    }

    let resolved = [...normalized];
    const selected = [...normalized];
    const hasCreate = resolved.includes(TOOL_IDS.Create);
    const hasEdit = resolved.includes(TOOL_IDS.Edit);
    const hasApplyPatch = resolved.includes(TOOL_IDS.ApplyPatch);

    if (hasCreate || hasEdit || hasApplyPatch) {
      const fileEditToolProfile = this.getFileEditToolProfile(model);

      if (fileEditToolProfile === FileEditToolProfile.ApplyPatch) {
        resolved = resolved.filter(
          (tool) => tool !== TOOL_IDS.Create && tool !== TOOL_IDS.Edit
        );
        if (!hasApplyPatch) resolved.push(TOOL_IDS.ApplyPatch);
      } else if (fileEditToolProfile === FileEditToolProfile.CreateEdit) {
        resolved = resolved.filter((tool) => tool !== TOOL_IDS.ApplyPatch);
        if (hasApplyPatch) {
          if (!hasCreate) resolved.push(TOOL_IDS.Create);
          if (!hasEdit) resolved.push(TOOL_IDS.Edit);
        }
      } else if (!fileEditToolProfile) {
        warnings.push(
          'Model inherits from parent. File editing access will include both tool profiles.'
        );
        if (!hasApplyPatch) resolved.push(TOOL_IDS.ApplyPatch);
        if (hasApplyPatch) {
          if (!hasCreate) resolved.push(TOOL_IDS.Create);
          if (!hasEdit) resolved.push(TOOL_IDS.Edit);
        }
      }
    }

    const hiddenApplied = this.ensureHiddenTools(resolved);
    const finalSet = new Set(
      hiddenApplied.filter((tool) => !FORBIDDEN_TOOL_IDS.has(tool))
    );

    if (finalSet.has(TOOL_IDS.Execute) && !finalSet.has(TOOL_IDS.Read)) {
      warnings.push(
        "Execute without Read access may limit the droid's ability to verify command effects"
      );
    }

    const resolvedTools = Array.from(finalSet);
    return {
      resolved: resolvedTools,
      selected,
      persisted: savedAsGiven ? tools : resolvedTools,
      errors,
      warnings,
    };
  }

  /** Whether the config opts into the guarded broad read-only tool policy. */
  static usesReadOnlyPolicy(tools: DroidToolConfig | undefined): boolean {
    return tools === 'read-only';
  }

  /**
   * Check if a name is valid
   */
  private static isValidName(name: string): boolean {
    return /^[a-z0-9-_]+$/.test(name);
  }

  /**
   * The normalized tool selection with MCP access scoped to `mcpServers`:
   * `resolved` is the tool list a droid runs with, and `errors` names what
   * the selection asked for but cannot get.
   */
  static expandTools({
    tools,
    model,
    mcpServers,
  }: DroidToolSelectionOptions): DroidToolNormalization {
    const normalization = this.normalizeTools(tools, model);
    if (mcpServers === undefined) {
      return normalization;
    }

    const mcpTools = new Set(getMcpTools());
    return {
      ...normalization,
      resolved: Array.from(
        new Set([
          ...normalization.resolved.filter((tool) => !mcpTools.has(tool)),
          ...getMcpToolsForServers(mcpServers),
        ])
      ),
    };
  }

  /**
   * Restrictive complement of a subagent tool allowlist: every registered tool
   * (built-in, special, and MCP), by {@link droidToolName}, that is NOT in
   * `enabledToolIds`.
   *
   * The Subagents V2 session path can only enforce tool scoping through
   * `disabledToolIds` (session `enabledToolIds` is additive opt-in, never a
   * restrictive allowlist), so a custom droid's `tools` allowlist must be
   * translated into the set of tools to disable on the child session.
   */
  static getDisabledToolIdComplement(enabledToolIds: string[]): string[] {
    const allowSet = new Set(enabledToolIds);
    const complement = new Set<string>();
    for (const tool of getTUIToolRegistry().getAllTools()) {
      const name = droidToolName(tool);
      if (!allowSet.has(name)) {
        complement.add(name);
      }
    }
    return Array.from(complement);
  }

  /**
   * The ids in a session's opt-in grant whose tools a subagent allowlist
   * names, so the subagent session can carry them in its `enabledToolIds`.
   *
   * The allowlist names each tool by {@link droidToolName}, while opt-in
   * gates such as the native Slack tools' read the registry id that the grant
   * stores. Tools whose id equals their model-facing name already match
   * through the allowlist itself.
   */
  static getListedGrantedToolIds(
    expandedTools: string[],
    grantedToolIds: string[]
  ): string[] {
    const registry = getTUIToolRegistry();
    return grantedToolIds.filter((id) => {
      const tool = registry.getTool(id);
      return tool !== undefined && expandedTools.includes(droidToolName(tool));
    });
  }

  /**
   * A subagent's `enabledToolIds` without the ids
   * {@link getListedGrantedToolIds} added for it: the tools its droid lists,
   * from which a resume derives its grants again.
   */
  static withoutListedGrantedToolIds(enabledToolIds: string[]): string[] {
    const registry = getTUIToolRegistry();
    return enabledToolIds.filter((id) => {
      const tool = registry.getTool(id);
      if (tool === undefined) return true;
      const name = droidToolName(tool);
      return name === id || !enabledToolIds.includes(name);
    });
  }

  static getUserSelectableToolIds(): string[] {
    // Custom droids run as Task children, where depth-one policy strips Task.
    // Keep the unusable option out of the picker while preserving
    // already-persisted Task selections through deriveUserVisibleTools /
    // expandTools.
    return USER_VISIBLE_TOOL_IDS.filter(
      (visibleToolId) => visibleToolId !== TOOL_IDS.Task
    );
  }

  static deriveUserVisibleTools(
    resolvedTools: string[],
    model?: DroidModel
  ): string[] {
    const fileEditToolProfile = this.getFileEditToolProfile(model);
    const resolvedSet = new Set(resolvedTools);
    const selection = new Set<string>();
    const hasApplyPatch = resolvedSet.has(TOOL_IDS.ApplyPatch);
    const hasCreate = resolvedSet.has(TOOL_IDS.Create);
    const hasEdit = resolvedSet.has(TOOL_IDS.Edit);

    if (fileEditToolProfile === FileEditToolProfile.ApplyPatch) {
      if (hasApplyPatch) {
        selection.add(TOOL_IDS.Create);
        selection.add(TOOL_IDS.Edit);
      }
    } else if (fileEditToolProfile === FileEditToolProfile.CreateEdit) {
      if (hasCreate) selection.add(TOOL_IDS.Create);
      if (hasEdit) selection.add(TOOL_IDS.Edit);
    } else {
      if (hasCreate) selection.add(TOOL_IDS.Create);
      if (hasEdit) selection.add(TOOL_IDS.Edit);
    }

    USER_VISIBLE_TOOL_IDS.forEach((visibleToolId) => {
      if (
        visibleToolId !== TOOL_IDS.Create &&
        visibleToolId !== TOOL_IDS.Edit &&
        resolvedSet.has(visibleToolId)
      ) {
        selection.add(visibleToolId);
      }
    });

    // Also include MCP tools that are in the resolved list
    const mcpToolIds = getMcpTools();
    for (const mcpToolId of mcpToolIds) {
      if (resolvedSet.has(mcpToolId)) {
        selection.add(mcpToolId);
      }
    }

    return [...selection];
  }

  static resolveUserFacingTools({
    tools,
    model,
    mcpServers,
  }: DroidToolSelectionOptions): {
    isFullAccess: boolean;
    userTools: string[];
    resolved: string[];
    selected: string[];
    warnings: string[];
    errors: string[];
  } {
    const { resolved, selected, warnings, errors } = this.expandTools({
      tools,
      model,
      mcpServers,
    });
    const userTools = this.deriveUserVisibleTools(resolved, model);

    // Only an omitted `tools` grants every tool. An explicit list that
    // resolves to nothing, such as one naming a disconnected server's tool,
    // runs with only the hidden tools; showing it as all tools would let
    // Edit save it unrestricted. A server selection scopes MCP access even
    // when built-in tools are unrestricted.
    const isFullAccess = mcpServers === undefined && tools === undefined;

    return {
      isFullAccess,
      userTools,
      resolved,
      selected,
      warnings,
      errors,
    };
  }

  /**
   * Suggest fixes for common validation errors
   */
  private static ensureHiddenTools(tools: string[]): string[] {
    const deduped = new Set(tools);
    for (const hidden of HIDDEN_TOOL_IDS) {
      deduped.add(hidden);
    }
    return Array.from(deduped);
  }

  /**
   * The concrete model a droid's `model` names right now. A version wildcard
   * or tier alias (e.g. `claude-opus-*`) is the model it names among
   * `availableModels`, undefined when it names none. An older spelling the
   * registry still knows (e.g. `gemini-3-pro-preview`) is the id the registry
   * runs it as. Any other value, a custom model id included, is returned
   * unchanged: a custom id names only the model saved under exactly that id.
   */
  static resolveLatestModel(
    model: DroidModel | undefined,
    availableModels: string[]
  ): DroidModel | undefined {
    if (!model) return model;
    if (isLatestModelAlias(model)) {
      return resolveLatestModelAlias(model, (candidate) =>
        availableModels.includes(candidate)
      );
    }
    return resolveModelId(model) ?? model;
  }

  /**
   * Whether the model a droid's `model` names is in `availableModels`: every
   * model the caller accepts, built-in and custom.
   */
  static validateModel(
    model: DroidModel | undefined,
    availableModels: string[]
  ): DroidValidationResult {
    const errors: string[] = [];
    if (model && model !== 'inherit') {
      const resolved = this.resolveLatestModel(model, availableModels) ?? model;
      if (!availableModels.includes(resolved)) {
        errors.push(
          `Invalid model: ${model}. Available models: ${['inherit', ...availableModels].join(', ')}`
        );
      }
    }
    return { valid: errors.length === 0, errors, warnings: [] };
  }

  static getFileEditToolProfile(
    model?: DroidModel
  ): FileEditToolProfile | null {
    if (!model || model === 'inherit' || isRouterModel(model)) {
      return null;
    }

    const customModel = findCustomModel(
      model,
      getSettingsService().getCustomModels()
    );
    return resolveFileEditToolProfile({
      modelId: model,
      customModel: customModel ?? undefined,
    });
  }

  static validateReasoningEffort(
    model: DroidModel,
    effort: ReasoningEffort
  ): boolean {
    if (model === 'inherit') {
      return true;
    }

    const config = getTuiModelConfig(model);
    // Cast settings ReasoningEffort to llm ReasoningEffort for comparison
    return config.supportedReasoningEfforts.includes(
      effort as LlmReasoningEffort
    );
  }

  static getSuggestions(errors: string[]): string[] {
    const suggestions: string[] = [];

    for (const error of errors) {
      if (error.includes('Invalid model')) {
        suggestions.push(`Use a valid model`);
      } else if (error.includes('Invalid tools')) {
        suggestions.push(
          'Check tool names against the available tools list or use a category like "read-only"'
        );
      } else if (error.includes('name must be alphanumeric')) {
        suggestions.push(
          'Use only lowercase letters, numbers, hyphens, and underscores in the name'
        );
      }
    }

    return suggestions;
  }
}
