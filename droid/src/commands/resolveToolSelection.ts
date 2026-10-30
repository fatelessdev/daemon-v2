import {
  askUserTool,
  proposeWorkstreamTool,
  exitSpecModeTool,
  getAgentEffectivenessUsageTool,
  scriptCliTool,
  slackArchiveCodeChannelTool,
  slackCreateOrUpdateCodeChannelTool,
  slackListChannelsTool,
  slackPostFileTool,
  slackPostMessageTool,
  storeAgentReadinessReportRemoteTool,
  taskCliTool,
  toolSearchCliTool,
  waitForScriptCliTool,
} from '@factory/droid-core/tools/definitions';
import { ModelKind } from '@factory/droid-sdk-core/protocol/llm';
import { MetaError } from '@factory/logging/errors';

import { ExecCommandOptions, ToolSelectionResult } from '@/commands/types';
import { getReadOnlyModeToolIds } from '@/exec/tool-groups';
import { selectMcpTools } from '@/mcp/utils';
import { getDefaultModelId } from '@/models/availability';
import { getTuiModelConfig } from '@/models/config';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { getSessionService } from '@/services/SessionService';
import {
  evaluateToolEnabled,
  resolveToolModelContext,
} from '@/utils/toolAvailability';
import type { ToolModelContext } from '@/utils/toolAvailability/types';
import {
  buildIdentifierMap,
  getRegisteredTools,
  isHiddenTool,
} from '@/utils/toolCatalog';

import type { FactoryTool } from '@factory/droid-core/tools/types';

function normalizeIdentifier(value: string): string {
  return value.trim().toLowerCase();
}

function mergeToolSelectors(...groups: Array<string[] | undefined>): string[] {
  return [...new Set(groups.flatMap((group) => group ?? []))];
}

export function normalizeToolSelectionOptions(
  options: ExecCommandOptions
): ExecCommandOptions {
  const onlyTools = options.onlyTools ?? [];
  const usesNewFlags =
    onlyTools.length > 0 ||
    (options.addTools?.length ?? 0) > 0 ||
    (options.removeTools?.length ?? 0) > 0;
  const usesLegacyFlags = [
    options.enabledTools,
    options.additionalTools,
    options.disabledTools,
    options.restrictTools,
  ].some((selectors) => (selectors?.length ?? 0) > 0);
  if (usesNewFlags && usesLegacyFlags) {
    throw new MetaError(
      'Invalid flags: new and legacy tool-selection flags cannot be combined.'
    );
  }

  const onlyAndAddedTools = mergeToolSelectors(onlyTools, options.addTools);
  return {
    ...options,
    onlyTools: undefined,
    addTools: undefined,
    removeTools: undefined,
    enabledTools:
      onlyTools.length > 0 ? onlyAndAddedTools : options.enabledTools,
    additionalTools:
      onlyTools.length > 0
        ? options.additionalTools
        : mergeToolSelectors(options.additionalTools, options.addTools),
    disabledTools: mergeToolSelectors(
      options.disabledTools,
      options.removeTools
    ),
    restrictTools:
      onlyTools.length > 0 ? onlyAndAddedTools : options.restrictTools,
  };
}

function parseMcpSelector(
  raw: string
): { serverName: string; toolName?: string } | undefined {
  const [encodedServerName, ...encodedToolNames] = raw
    .trim()
    .slice('mcp:'.length)
    .split('/');
  const encodedToolName = encodedToolNames[0];
  if (
    !encodedServerName ||
    encodedToolNames.length > 1 ||
    encodedToolName === ''
  ) {
    return undefined;
  }

  const serverName = decodeURIComponent(encodedServerName);
  if (!serverName.trim()) {
    return undefined;
  }
  if (encodedToolName === undefined) {
    return { serverName };
  }

  const toolName = decodeURIComponent(encodedToolName);
  return toolName ? { serverName, toolName } : undefined;
}

function resolveToolsByIdentifier(
  raw: string,
  identifierMap: Map<string, FactoryTool>,
  tools: FactoryTool[]
): FactoryTool[] {
  const normalized = normalizeIdentifier(raw);
  if (normalized.startsWith('mcp:')) {
    try {
      const selector = parseMcpSelector(raw);
      return selector ? selectMcpTools(tools, [selector]) : [];
    } catch {
      return [];
    }
  }
  const exact = identifierMap.get(normalized);
  return exact ? [exact] : [];
}

interface ResolveToolSelectionOptions {
  allowCombinedToolOverrides?: boolean;
  additiveToolIds?: string[];
  persistEnabledSpecialTools?: boolean;
  /**
   * Ignore temporarily unregistered enabled/additional/disabled identifiers
   * while retaining their raw restrictive semantics. Used by live exec policy
   * after initial CLI validation has already succeeded.
   */
  ignoreUnknownToolOverrides?: boolean;
  /**
   * When true, unknown/hidden `restrictTools` identifiers are skipped instead
   * of throwing. Used by the protocol layer, which persists raw restrict lists
   * that may temporarily reference unregistered tools (e.g. disconnected MCP
   * tools). A non-empty raw restrict list still keeps the restriction active,
   * so an all-unknown list collapses the allowlist to empty rather than
   * silently disabling the restriction.
   */
  ignoreUnknownRestrictTools?: boolean;
  /**
   * Keep Task available at depth 0 regardless of autonomy, unless it is
   * disabled or excluded by a restrict list. Protocol sessions use this so
   * that restricting unrelated tools does not silently remove subagents
   * (unrestricted protocol sessions already expose Task at every autonomy
   * level). The exec CLI keeps its `--auto high` opt-in.
   */
  taskAvailableAtAnyAutonomy?: boolean;
}

/**
 * Model-specific file tool routing: maps tools that are disabled for the
 * resolved file-edit profile to their equivalent alternative. Used to generate
 * helpful warning messages instead of confusing "not available" errors.
 */
const FILE_TOOL_ALTERNATIVES: Partial<Record<string, string>> = {
  'edit-cli': 'ApplyPatch',
  'create-cli': 'ApplyPatch',
  'apply-patch-cli': 'Edit + Create',
};
const FILE_EDIT_TOOL_IDS = new Set(Object.keys(FILE_TOOL_ALTERNATIVES));

function addToolWithDeferredLoader(
  target: Set<string>,
  tool: FactoryTool
): void {
  target.add(tool.id);
  if (tool.deferred) {
    target.add(toolSearchCliTool.id);
  }
}

function addToolToAllowedSets(
  allowed: Set<string>,
  baseAllowed: Set<string>,
  tool: FactoryTool
): void {
  addToolWithDeferredLoader(allowed, tool);
  addToolWithDeferredLoader(baseAllowed, tool);
}

function ensureDeferredLoaderForAllowedTools(
  tools: FactoryTool[],
  allowed: Set<string>,
  baseAllowed: Set<string>
): void {
  if (tools.some((tool) => allowed.has(tool.id) && tool.deferred)) {
    allowed.add(toolSearchCliTool.id);
    baseAllowed.add(toolSearchCliTool.id);
  }
}

/**
 * Get tool IDs organized by category for auto-approval
 */
export function resolveToolSelection(
  rawOptions: ExecCommandOptions,
  resolveOptions: ResolveToolSelectionOptions = {}
): ToolSelectionResult {
  const options = normalizeToolSelectionOptions(rawOptions);
  if (
    !resolveOptions.allowCombinedToolOverrides &&
    (options.enabledTools?.length ?? 0) > 0 &&
    (options.disabledTools?.length ?? 0) > 0
  ) {
    throw new MetaError(
      'Invalid tool selection: a fixed tool set and removed tools cannot be used together.'
    );
  }

  const mainModel = options.model ?? getDefaultModelId();
  const activeModel = options.specModel ?? mainModel;

  const modelConfig = getTuiModelConfig(activeModel);
  const mainModelConfig = getTuiModelConfig(mainModel);

  const tools = getRegisteredTools();
  const identifierMap = buildIdentifierMap(tools);

  const requestedEnabledToolIds = [
    ...(options.enabledTools ?? []),
    ...(options.additionalTools ?? []),
  ];

  // Enable special tools if explicitly requested via a tool opt-in flag.
  // These tools are disabled by default and need to be added to enabledToolIds
  const specialTools = [
    slackPostFileTool,
    slackPostMessageTool,
    slackCreateOrUpdateCodeChannelTool,
    slackArchiveCodeChannelTool,
    slackListChannelsTool,
    storeAgentReadinessReportRemoteTool,
    getAgentEffectivenessUsageTool,
  ];
  if (resolveOptions.persistEnabledSpecialTools !== false) {
    // Selectors may use either spelling (the stable id or the model-facing
    // llmId); the grant always stores the stable id.
    const requestedSelectors = new Set(
      requestedEnabledToolIds.map(normalizeIdentifier)
    );
    for (const tool of specialTools) {
      if (
        requestedSelectors.has(normalizeIdentifier(tool.id)) ||
        requestedSelectors.has(normalizeIdentifier(tool.llmId ?? tool.id))
      ) {
        const currentEnabled = getSessionService().getEnabledToolIds() ?? [];
        if (!currentEnabled.includes(tool.id)) {
          getSessionService().setEnabledToolIds([...currentEnabled, tool.id]);
        }
      }
    }
  }

  const allToolIds = tools.map((tool) => tool.id);
  const readOnlyToolIds = getReadOnlyModeToolIds();

  const availability = new Map<string, boolean>();
  const modelContexts = new Map<string, ToolModelContext>();
  const evaluateAvailability = (
    tool: FactoryTool,
    model: string,
    config: ReturnType<typeof getTuiModelConfig>
  ): boolean => {
    if (config.kind === ModelKind.Router && FILE_EDIT_TOOL_IDS.has(tool.id)) {
      return true;
    }
    let modelContext = modelContexts.get(model);
    if (modelContext === undefined) {
      modelContext = resolveToolModelContext(model);
      modelContexts.set(model, modelContext);
    }
    return evaluateToolEnabled(tool, modelContext, {
      enabledToolIds: resolveOptions.additiveToolIds,
    }).enabled;
  };
  const isAvailableForModel = (tool: FactoryTool): boolean => {
    if (!availability.has(tool.id)) {
      availability.set(
        tool.id,
        evaluateAvailability(tool, activeModel, modelConfig)
      );
    }
    return availability.get(tool.id) ?? false;
  };
  const isAvailableForSelection = (tool: FactoryTool): boolean =>
    isAvailableForModel(tool) ||
    (options.specModel !== undefined &&
      mainModel !== activeModel &&
      evaluateAvailability(tool, mainModel, mainModelConfig));

  for (const tool of tools) {
    if (isHiddenTool(tool.id)) {
      readOnlyToolIds.delete(tool.id);
    }
  }

  // Tool availability is determined here, not by autonomyMode.
  // Without --auto, only read-only tools (+ Execute for low-risk commands) are available.
  // With --auto or --skip-permissions-unsafe, all tools are available and autonomyMode
  // separately governs what risk level the Execute tool auto-approves.
  const autoLevelBaseAllowed =
    options.skipPermissionsUnsafe || options.auto
      ? new Set(allToolIds)
      : new Set(readOnlyToolIds);

  for (const tool of tools) {
    isAvailableForModel(tool);
  }

  const enableRaw = options.enabledTools ?? [];
  const additionalRaw = options.additionalTools ?? [];
  const disableRaw = options.disabledTools ?? [];
  const restrictRaw = options.restrictTools ?? [];

  const unknownIdentifiers: string[] = [];
  const disallowedIdentifiers: string[] = [];
  const warningMessages = new Set<string>();
  const enableSet = new Set<string>();
  const additionalSet = new Set<string>();
  const disableSet = new Set<string>();
  const restrictSet = new Set<string>();

  const modelDisplay = modelConfig.displayName ?? activeModel;

  for (const raw of enableRaw) {
    const matches = resolveToolsByIdentifier(raw, identifierMap, tools);
    if (matches.length === 0) {
      if (resolveOptions.ignoreUnknownToolOverrides) continue;
      unknownIdentifiers.push(raw);
      continue;
    }
    for (const lookup of matches) {
      if (isHiddenTool(lookup.id)) {
        if (resolveOptions.ignoreUnknownToolOverrides) continue;
        disallowedIdentifiers.push(raw);
        continue;
      }
      if (!isAvailableForSelection(lookup)) {
        const llmId = lookup.llmId ?? lookup.id;
        const alternative = FILE_TOOL_ALTERNATIVES[lookup.id];
        const reason = alternative
          ? `${modelDisplay} uses ${alternative} instead`
          : `not supported by ${modelDisplay}`;
        warningMessages.add(`Tool "${llmId}" skipped (${reason}).`);
        continue;
      }
      addToolWithDeferredLoader(enableSet, lookup);
    }
  }

  for (const raw of additionalRaw) {
    const matches = resolveToolsByIdentifier(raw, identifierMap, tools);
    if (matches.length === 0) {
      if (resolveOptions.ignoreUnknownToolOverrides) continue;
      unknownIdentifiers.push(raw);
      continue;
    }
    for (const lookup of matches) {
      if (isHiddenTool(lookup.id)) {
        if (resolveOptions.ignoreUnknownToolOverrides) continue;
        disallowedIdentifiers.push(raw);
        continue;
      }
      if (!isAvailableForSelection(lookup)) {
        const llmId = lookup.llmId ?? lookup.id;
        const alternative = FILE_TOOL_ALTERNATIVES[lookup.id];
        const reason = alternative
          ? `${modelDisplay} uses ${alternative} instead`
          : `not supported by ${modelDisplay}`;
        warningMessages.add(`Tool "${llmId}" skipped (${reason}).`);
        continue;
      }
      addToolWithDeferredLoader(additionalSet, lookup);
    }
  }

  for (const raw of disableRaw) {
    const matches = resolveToolsByIdentifier(raw, identifierMap, tools);
    if (matches.length === 0) {
      if (resolveOptions.ignoreUnknownToolOverrides) continue;
      unknownIdentifiers.push(raw);
      continue;
    }
    for (const lookup of matches) {
      if (isHiddenTool(lookup.id)) {
        if (resolveOptions.ignoreUnknownToolOverrides) continue;
        disallowedIdentifiers.push(raw);
        continue;
      }
      disableSet.add(lookup.id);
    }
  }
  // ProposeWorkstream blocks on the same user answer as AskUser, so any caller
  // that disables AskUser, including backends that predate the split, also
  // disables it.
  if (disableSet.has(askUserTool.id)) {
    disableSet.add(proposeWorkstreamTool.id);
  }

  for (const raw of restrictRaw) {
    const matches = resolveToolsByIdentifier(raw, identifierMap, tools);
    if (matches.length === 0) {
      if (resolveOptions.ignoreUnknownRestrictTools) continue;
      unknownIdentifiers.push(raw);
      continue;
    }
    for (const lookup of matches) {
      if (isHiddenTool(lookup.id)) {
        if (resolveOptions.ignoreUnknownRestrictTools) continue;
        disallowedIdentifiers.push(raw);
        continue;
      }
      restrictSet.add(lookup.id);
    }
  }

  if (unknownIdentifiers.length > 0) {
    throw new MetaError('Unknown tool identifier(s)', {
      matches: unknownIdentifiers,
    });
  }

  if (disallowedIdentifiers.length > 0) {
    throw new MetaError('Tool not available in exec mode', {
      matches: disallowedIdentifiers,
    });
  }

  // Legacy `--enabled-tools` must be a subset of `--restrict-tools` when both
  // are set:
  // enabling a tool the restriction excludes is contradictory. The implicit
  // `tool-search-cli` dependency (added for deferred tools) is exempt — it is
  // re-added automatically for surviving tools after the intersection.
  if (enableSet.size > 0 && restrictSet.size > 0) {
    const notRestricted = Array.from(enableSet).filter(
      (id) => id !== toolSearchCliTool.id && !restrictSet.has(id)
    );
    if (notRestricted.length > 0) {
      throw new MetaError(
        'Invalid flags: every legacy --enabled-tools entry must also appear in --restrict-tools.',
        { matches: notRestricted }
      );
    }
  }

  // Raw input presence keeps an explicit allowlist restrictive even when every
  // requested tool is unavailable for both the spec and main model.
  const hasEnableOverrides = enableRaw.length > 0;
  const baseAllowed = hasEnableOverrides
    ? new Set<string>(enableSet)
    : autoLevelBaseAllowed;

  const allowed = new Set<string>(baseAllowed);
  for (const id of enableSet) {
    allowed.add(id);
  }
  for (const id of additionalSet) {
    if (!disableSet.has(id)) {
      allowed.add(id);
    }
  }
  for (const id of disableSet) {
    allowed.delete(id);
  }

  // Additive opt-ins from `additiveToolIds` (typically session state from the
  // protocol layer). Unlike the restrictive only-tools set, these ADD
  // to `allowed` without collapsing `baseAllowed`. Invalid entries are skipped
  // silently because this is persisted state, not typed input.
  for (const raw of resolveOptions.additiveToolIds ?? []) {
    const lookup = identifierMap.get(normalizeIdentifier(raw));
    if (!lookup) continue;
    if (isHiddenTool(lookup.id)) continue;
    if (!isAvailableForModel(lookup)) continue;
    if (disableSet.has(lookup.id)) continue;
    addToolWithDeferredLoader(allowed, lookup);
  }

  // Special handling for ExitSpecMode tool when --use-spec is provided
  if (options.useSpec || options.specModel) {
    if (!disableSet.has(exitSpecModeTool.id)) {
      addToolToAllowedSets(allowed, baseAllowed, exitSpecModeTool);
    }
    if (!disableSet.has(askUserTool.id) && isAvailableForModel(askUserTool)) {
      addToolToAllowedSets(allowed, baseAllowed, askUserTool);
    }
  } else if (
    !enableSet.has(exitSpecModeTool.id) &&
    !additionalSet.has(exitSpecModeTool.id)
  ) {
    // No spec-mode approval flow to drive, so drop it from the all-tools
    // default unless explicitly opted in via --only-tools or --add-tools.
    allowed.delete(exitSpecModeTool.id);
    baseAllowed.delete(exitSpecModeTool.id);
  }

  for (const tool of tools) {
    if (isHiddenTool(tool.id)) {
      baseAllowed.delete(tool.id);
      allowed.delete(tool.id);
    }
  }

  // Task tool is opt-in for the exec CLI: enable only for --auto high or
  // --skip-permissions-unsafe at depth 0 (prevents subagent recursion).
  // Protocol sessions opt in at every autonomy level. At depth > 0, always
  // remove it even if the "all tools" path added it. Respect explicit
  // --remove-tools.
  const currentDepth = options.depth ?? getExecRuntimeConfig().getDepth();
  const taskInProtocolBaseline =
    resolveOptions.taskAvailableAtAnyAutonomy === true && currentDepth === 0;
  if (
    (options.auto === 'high' ||
      options.skipPermissionsUnsafe ||
      taskInProtocolBaseline) &&
    currentDepth === 0 &&
    !disableSet.has(taskCliTool.id)
  ) {
    addToolToAllowedSets(allowed, baseAllowed, taskCliTool);
  } else if (!enableSet.has(taskCliTool.id)) {
    allowed.delete(taskCliTool.id);
    baseAllowed.delete(taskCliTool.id);
  }

  // The only-tools ceiling is a pure intersection. Only the listed tools
  // survive; each still obeys the permission/autonomy gating already applied
  // above (no elevation). Spec-mode infrastructure tools are exempt so the
  // mode keeps working. Transport dependencies are restored below only for
  // surviving tools.
  //
  // The intersection is keyed on raw input presence (not `restrictSet.size`):
  // a non-empty restrict list that resolves to zero known tools must collapse
  // the allowlist to empty, never fall through to "unrestricted".
  if (restrictRaw.length > 0) {
    const exemptFromRestriction = new Set<string>();
    if (options.useSpec || options.specModel) {
      exemptFromRestriction.add(exitSpecModeTool.id);
      exemptFromRestriction.add(askUserTool.id);
    }
    for (const id of Array.from(allowed)) {
      if (!restrictSet.has(id) && !exemptFromRestriction.has(id)) {
        allowed.delete(id);
      }
    }
    for (const id of Array.from(baseAllowed)) {
      if (!restrictSet.has(id) && !exemptFromRestriction.has(id)) {
        baseAllowed.delete(id);
      }
    }
  }

  // Carriers transport this same tool ceiling; they grant no nested bindings.
  // Restore them after selection so --only-tools and legacy restrictions agree.
  // Their availability follows the session's tool execution mode, which can
  // change after a frozen allowlist is built (an Auto Model session routing to
  // a Script model), so it is left to the live catalog and dispatch checks.
  const scriptCarriers = [scriptCliTool, waitForScriptCliTool];
  for (const set of [allowed, baseAllowed]) {
    const hasNonCarrier = [...set].some(
      (id) => !scriptCarriers.some((tool) => tool.id === id)
    );
    if (
      !hasNonCarrier &&
      restrictSet.size > 0 &&
      [...restrictSet].every((id) =>
        scriptCarriers.some((tool) => tool.id === id)
      )
    ) {
      warningMessages.add(
        'Script and WaitForScript require other allowed tools; the carrier-only selection leaves no tools available.'
      );
    }
    for (const carrier of scriptCarriers) {
      const registered = identifierMap.get(carrier.id);
      if (
        hasNonCarrier &&
        registered &&
        !isHiddenTool(registered.id) &&
        !disableSet.has(registered.id)
      ) {
        set.add(registered.id);
      } else {
        set.delete(carrier.id);
      }
    }
  }

  ensureDeferredLoaderForAllowedTools(tools, allowed, baseAllowed);

  // Task is not read-only; it joins the default-allowed set only because
  // protocol sessions expose it at every autonomy level.
  const defaultAllowedToolIds = new Set(readOnlyToolIds);
  if (taskInProtocolBaseline) {
    defaultAllowedToolIds.add(taskCliTool.id);
  }

  return {
    tools,
    allowed,
    baseAllowed,
    defaultAllowedToolIds,
    availability,
    warnings: Array.from(warningMessages),
    model: activeModel,
  };
}

/**
 * Builds the live exec tool-policy ceiling used when discovery can continue
 * after the first turn starts.
 */
export function createExecAllowedToolIdsProvider(
  options: ExecCommandOptions
): () => ReadonlySet<string> {
  return () => {
    const sessionService = getSessionService();
    const hasActiveSession = sessionService.getCurrentSessionId() !== null;
    // Once a session exists, spec mode is whatever the live session says it
    // is: approving ExitSpecMode flips SessionService to Auto, and the
    // captured launch-time --use-spec/--spec-model values must not keep
    // spec-only infrastructure (e.g. ExitSpecMode) exposed for the rest of
    // the in-process loop. The CLI flags only apply before session
    // initialization, when the session's interaction mode is not yet set.
    const isSpecModeActive = hasActiveSession
      ? sessionService.isSpecMode()
      : options.useSpec === true || options.specModel !== undefined;

    return resolveToolSelection(
      {
        ...options,
        model:
          options.model ??
          (hasActiveSession ? sessionService.getModel() : undefined),
        useSpec: isSpecModeActive,
        specModel: isSpecModeActive
          ? hasActiveSession
            ? (options.specModel ?? sessionService.getSpecModeModel())
            : options.specModel
          : undefined,
      },
      {
        allowCombinedToolOverrides: true,
        persistEnabledSpecialTools: false,
        ignoreUnknownToolOverrides: true,
        ignoreUnknownRestrictTools: true,
      }
    ).allowed;
  };
}
