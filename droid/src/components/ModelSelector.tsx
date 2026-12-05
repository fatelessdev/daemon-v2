import { Fzf } from 'fzf';
import { Box, Text } from 'ink';
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  ModelProvider,
  ReasoningEffort,
  ROUTER_MODEL_IDS,
} from '@factory/droid-sdk-core/protocol/llm';
import { formatRelativeTime } from '@factory/utils/format';
import {
  getAvailableSuccessorModelId,
  getPromoLabel,
  getTokenMultiplier,
  FUSION_PRESET,
  isRouterModel,
  isStandardPoolModel,
  MISSION_ORCHESTRATOR_MODEL_WARNING,
  MISSION_ORCHESTRATOR_RECOMMENDED_MODELS,
  parseUserModelSelection,
  resolveLegacyModelSelection,
} from '@factory/utils/llm';
import {
  applyModelPolicy,
  findCustomModel,
  getCustomModelCatalogId,
} from '@factory/utils/models';

import { COLORS } from '@/components/chat/themedColors';
import {
  STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT,
  STANDARD_MENU_VISIBLE_ROW_COUNT,
} from '@/components/common/constants';
import { MenuListRegion } from '@/components/common/enums';
import { FilterableMenuContainer } from '@/components/common/FilterableMenuContainer';
import { getWindowedListSlice } from '@/components/common/getWindowedListSlice';
import { getMenuContentWidth } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { getMultiplierDisplay } from '@/components/getMultiplierDisplay';
import { LegacyModelWarning } from '@/components/LegacyModelWarning';
import type { ModelSelectorFusionOption } from '@/components/types';
import { KeypressLayer } from '@/contexts/enums';
import { useFeatureFlagValue } from '@/feature-flags/hooks';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { plainChar } from '@/keyboard/keyEventMatcher';
import { useAvailableModels } from '@/models/availability';
import {
  getTuiModelConfig,
  getReasoningEffortDisplayName,
} from '@/models/config';
import { hasAnyAllowedFactoryRouterCandidate } from '@/models/factoryRouterAvailability';
import { getFusionDisplayName } from '@/models/fusion';
import { MODEL_SELECTOR_CHROME_ROWS } from '@/panes/constants';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import {
  getSettingsService,
  subscribeToEffectiveSettings,
} from '@/services/SettingsService';
import {
  displayWidth,
  getWrappedRowCount,
  getWrappedTextRowCount,
  padEndByDisplayWidth,
} from '@/utils/displayWidth';
import { validateModelAccess } from '@/utils/modelValidation';
import { cleanPastedText } from '@/utils/pasteHandler';

import type { StandardModelAvailability } from '@factory/common/billing';
import type { UserModelSelection } from '@factory/common/llm';
import type { AvailableModelConfig } from '@factory/droid-sdk-core/protocol/droid';
import type { ModelID } from '@factory/droid-sdk-core/protocol/llm';

const PROVIDER_COLLAPSED_MODEL_COUNT = 4;
const CUSTOM_COLLAPSED_MODEL_COUNT = 8;

type ModelTab = 'main' | 'spec' | 'orchestrator' | 'worker' | 'validator';

type TabDefaultModelIds = {
  defaultModelId?: string | null;
  defaultSpecModeModelId?: string | null;
  defaultMissionOrchestratorModelId?: string | null;
  defaultMissionWorkerModelId?: string | null;
  defaultMissionValidatorModelId?: string | null;
};

// Exhaustive over ModelTab so a new tab fails typecheck here instead of
// silently falling through to the `main` default (TS-003).
function getTabDefaultModelId(
  tab: ModelTab,
  defaults: TabDefaultModelIds
): string | null | undefined {
  switch (tab) {
    case 'spec':
      // Falsy check (not nullish): an explicitly empty-string spec default
      // means "no spec default configured", same as null/undefined.
      return defaults.defaultSpecModeModelId || defaults.defaultModelId;
    case 'orchestrator':
      return defaults.defaultMissionOrchestratorModelId;
    case 'worker':
      return defaults.defaultMissionWorkerModelId;
    case 'validator':
      return defaults.defaultMissionValidatorModelId;
    case 'main':
      return defaults.defaultModelId;
    default: {
      const _exhaustive: never = tab;
      return _exhaustive;
    }
  }
}
type ModelProviderGroup =
  | 'router'
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'factory'
  | 'xai'
  | 'custom'
  | 'other';

function isFusionLeadRow(row: { type: string; id?: string }): boolean {
  return row.type === 'model' && row.id === FUSION_PRESET.lead.modelId;
}

/**
 * Fusion reads as a variant of its lead model, so it sits right after that
 * model's first row, in the list and in search results alike.
 */
function insertFusionAfterLead<T extends { type: string; id?: string }>(
  rows: readonly T[],
  fusionRow: T
): T[] {
  const leadIndex = rows.findIndex(isFusionLeadRow);
  if (leadIndex === -1) return [...rows];
  return [
    ...rows.slice(0, leadIndex + 1),
    fusionRow,
    ...rows.slice(leadIndex + 1),
  ];
}

function getCollapsedModelCount(group: ModelProviderGroup): number {
  return group === 'custom'
    ? CUSTOM_COLLAPSED_MODEL_COUNT
    : PROVIDER_COLLAPSED_MODEL_COUNT;
}

function dedupeCustomModelsById<T extends { id: string }>(
  models: readonly T[]
): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];

  for (const model of models) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    unique.push(model);
  }

  return unique;
}

const MODEL_PROVIDER_GROUP_ORDER: ModelProviderGroup[] = [
  'router',
  'anthropic',
  'openai',
  'factory',
  'google',
  'xai',
  'custom',
  'other',
];

const MODEL_PROVIDER_GROUP_LABELS: Record<ModelProviderGroup, string> = {
  router: 'Optimized Routing',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  factory: 'Droid Core',
  xai: 'xAI',
  custom: 'Custom Models',
  other: 'Other',
};

function getModelProviderGroup(modelId: string): ModelProviderGroup {
  if (isRouterModel(modelId)) return 'router';
  const config = getTuiModelConfig(modelId);
  if (config.isCustom) return 'custom';

  switch (config.modelProvider) {
    case ModelProvider.ANTHROPIC:
      return 'anthropic';
    case ModelProvider.OPENAI:
      return 'openai';
    case ModelProvider.GOOGLE:
      return 'google';
    case ModelProvider.FACTORY:
      return 'factory';
    case ModelProvider.XAI:
      return 'xai';
    case ModelProvider.GENERIC_CHAT_COMPLETION_API:
      return 'custom';
    default:
      return 'other';
  }
}

interface ModelSelectorProps {
  currentModel: string;
  currentReasoningEffort?: ReasoningEffort;
  mainReasoningEffort?: ReasoningEffort | null;
  specModeModel?: string | null;
  specModeReasoningEffort?: ReasoningEffort | null;
  onSelect: (model: UserModelSelection) => void;
  onCancel: () => void;
  onOptionSelect?: (optionId: string) => void;
  onSpecModeConfig?: () => void;
  onSpecSelect?: (model: UserModelSelection) => void;
  onClearSpecModel?: () => void;
  hasSpecModel?: boolean;
  compatibleModelsOnly?: string[];
  isOrchestratorModelSelector?: boolean;
  initialTab?: ModelTab;
  title?: string;
  onSetAsDefault?: (
    modelId: string,
    reasoningEffort?: ReasoningEffort
  ) => void | Promise<void>;
  onSetSpecAsDefault?: (
    modelId: string,
    reasoningEffort?: ReasoningEffort
  ) => void | Promise<void>;
  defaultModelId?: string | null;
  defaultSpecModeModelId?: string | null;
  defaultDescription?: string;
  // Mission mode props
  missionMode?: boolean;
  missionWorkerModel?: string;
  missionWorkerReasoningEffort?: ReasoningEffort;
  missionValidatorModel?: string;
  missionValidatorReasoningEffort?: ReasoningEffort;
  defaultMissionOrchestratorModelId?: string | null;
  defaultMissionWorkerModelId?: string | null;
  defaultMissionValidatorModelId?: string | null;
  onMissionSelect?: (
    target: 'orchestrator' | 'worker' | 'validator',
    model: string
  ) => void;
  onSetMissionDefault?: (
    target: 'orchestrator' | 'worker' | 'validator',
    modelId: string
  ) => void | Promise<void>;
  /** Hide the Main/Spec tab toggle (e.g. when selecting a single mission role model) */
  hideTabs?: boolean;
  /**
   * Whether Standard models can be used right now. Unusable Standard rows
   * render disabled with their reset time; rows that may draw on Extra Usage
   * stay selectable with a warning.
   */
  standardModelAvailability?: StandardModelAvailability;
  additionalOptions?: Array<{ id: string; label: string }>;
  /**
   * Models the session's daemon reported. Set for a droid on another machine,
   * whose custom models are that machine's, so they replace this machine's.
   */
  sessionModels?: readonly AvailableModelConfig[];
  /**
   * Another machine's "keep using this legacy model" choices, for a picker that
   * changes that machine's defaults: the warning reads and records them there
   * instead of in this machine's settings.
   */
  legacyModels?: {
    overrides: readonly string[];
    acknowledge: (modelId: string) => void;
  };
  /**
   * Favorite (F) and dismiss-new (X) save to this machine's settings, so a
   * picker for another machine's defaults turns them off. New models then
   * stay in their provider groups.
   */
  canEditModelList?: boolean;
  /**
   * Effective pane height budget from PaneHost. When provided, the self-windowed
   * list box is derived from it (`min(STANDARD_MENU_VISIBLE_ROW_COUNT,
   * paneHeight - chromeRows)`) instead of a hardcoded row count, so the picker
   * fits the clamped pane on short terminals instead of overflowing it and
   * merging its borders. Undefined (rendered outside a pane) keeps the fixed
   * pre-pane window.
   */
  paneHeight?: number;
  /**
   * The Fusion entry for the Main tab; omitted when the session cannot offer
   * Fusion.
   */
  fusion?: ModelSelectorFusionOption;
  onFusionSelect?: () => void;
  /** Receives the session's effort while Fusion is current. */
  onSetFusionAsDefault?: (effort?: ReasoningEffort) => void;
}

// ---------------------------------------------------------------------------
// REMOVED: Legacy ModelSelector — was gated behind cli_reskin_v1=false
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// ModelSelector — tabs, search, custom keypress handling
// ---------------------------------------------------------------------------
function ModelSelectorContent({
  currentModel,
  currentReasoningEffort,
  mainReasoningEffort,
  specModeModel,
  specModeReasoningEffort,
  onSelect,
  onCancel,
  onOptionSelect,
  onSpecModeConfig,
  onSpecSelect,
  onClearSpecModel,
  hasSpecModel = false,
  compatibleModelsOnly,
  isOrchestratorModelSelector = false,
  initialTab,
  title,
  onSetAsDefault,
  onSetSpecAsDefault,
  defaultModelId,
  defaultSpecModeModelId,
  defaultDescription: _defaultDescription,
  missionMode = false,
  missionWorkerModel,
  missionWorkerReasoningEffort,
  missionValidatorModel,
  missionValidatorReasoningEffort,
  defaultMissionOrchestratorModelId,
  defaultMissionWorkerModelId,
  defaultMissionValidatorModelId,
  onMissionSelect,
  onSetMissionDefault,
  hideTabs = false,
  additionalOptions = [],
  sessionModels,
  legacyModels,
  canEditModelList = true,
  paneHeight,
  standardModelAvailability,
  fusion,
  onFusionSelect,
  onSetFusionAsDefault,
}: ModelSelectorProps) {
  const { t, i18n } = useTranslation();
  const { width: terminalWidth } = useTerminalDimensions();
  const settingsService = getSettingsService();
  const legacyHideDisabledModels = useFeatureFlagValue(
    FactoryFeatureFlags.HideOrgDisabledModels
  );
  const orgHideDisabledModels = useSyncExternalStore(
    subscribeToEffectiveSettings,
    useCallback(
      () => settingsService.getHideDisabledModels(),
      [settingsService]
    )
  );
  const hideOrgDisabledModels =
    orgHideDisabledModels ?? legacyHideDisabledModels;
  const [selectedTab, setSelectedTab] = useState<ModelTab>(
    initialTab ?? (missionMode ? 'orchestrator' : 'main')
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedProviderGroups, setExpandedProviderGroups] = useState<
    Set<ModelProviderGroup>
  >(() => new Set());
  // Legacy models (supersededModelIdSet) start fully collapsed behind
  // one toggle rather than the per-provider count-based collapse: they're
  // deliberately de-emphasized, not just numerous.
  const [legacySectionExpanded, setLegacySectionExpanded] = useState(false);
  // Set when the user selects (Enter) or sets as default (D) a legacy model
  // that needs confirmation (see SettingsService.resolveLegacyModelSelection):
  // replaces the list with a warning instead of committing outright.
  const [pendingLegacySelection, setPendingLegacySelection] = useState<{
    modelId: string;
    replacementModelId: ModelID;
    action: 'select' | 'set-default';
  } | null>(null);
  // Selection and search/list focus live in the canonical menu-list state
  // machine (`useMenuListSelection`, wired up right after `rows` below):
  // identity-based selection that survives row rebuilds, and focus transitions
  // that never move the selection (CLI-2129).

  const modelPolicy = getSettingsService().getModelPolicy();
  const allBuiltInModels = useAvailableModels();
  const processEnvironment = getAgentProcessHost().env();
  const [selectorRevision, setSelectorRevision] = useState(0);
  const resolvedFavoriteModelIds = useMemo(
    () => settingsService.getModelFavorites(),
    [settingsService, selectorRevision]
  );
  const dismissedNewModelIds = useMemo(
    () => new Set(settingsService.getDismissedNewModels()),
    [settingsService, selectorRevision]
  );

  const builtinModels = compatibleModelsOnly
    ? allBuiltInModels.filter((m) => compatibleModelsOnly.includes(m))
    : allBuiltInModels;

  const localCustomModelRows = useMemo(() => {
    const models = settingsService.getCustomModels();
    return Array.isArray(models) ? models : [];
  }, [settingsService]);

  // Listed by the id that runs each row, as the daemon catalog lists it: a
  // legacy row's stored id is not a `custom:` id and would be checked as a
  // managed model.
  const localCustomModels = useMemo(
    () =>
      dedupeCustomModelsById(
        localCustomModelRows.map((model) => ({
          id: getCustomModelCatalogId(model, localCustomModelRows),
        }))
      ),
    [localCustomModelRows]
  );

  const sessionCustomModelsById = useMemo(
    () =>
      sessionModels &&
      new Map(
        applyModelPolicy(
          sessionModels.filter((model) => model.isCustom),
          settingsService.getModelPolicy()
        ).map((model) => [model.id, model])
      ),
    [sessionModels, settingsService]
  );

  const allCustomModels: ReadonlyArray<{ id: string }> = useMemo(
    () =>
      sessionCustomModelsById
        ? [...sessionCustomModelsById.values()]
        : localCustomModels,
    [sessionCustomModelsById, localCustomModels]
  );

  const getRowModelConfig = useCallback(
    (id: string) => {
      const config = getTuiModelConfig(id);
      const sessionModel = sessionCustomModelsById?.get(id);
      return sessionModel
        ? {
            ...config,
            displayName: sessionModel.displayName,
            shortDisplayName: sessionModel.shortDisplayName,
            supportedReasoningEfforts: sessionModel.supportedReasoningEfforts,
          }
        : config;
    },
    [sessionCustomModelsById]
  );

  const customModels = compatibleModelsOnly
    ? allCustomModels.filter((m) => compatibleModelsOnly.includes(m.id))
    : allCustomModels;

  const isMissionOrchestratorTab =
    missionMode && selectedTab === 'orchestrator';
  // Auto Model is allowed on the mission worker tab (varied feature-impl
  // tasks are exactly the routing target). Excluded from orchestrator
  // (top-level reasoning needs flagship) and validator (verification
  // determinism > routing variance) until we have more confidence.
  const isFactoryRouterExcludedMissionTab =
    missionMode &&
    (selectedTab === 'orchestrator' || selectedTab === 'validator');

  const orderedBuiltInModels = useMemo(() => {
    const availableBuiltIns = new Set<string>(builtinModels);
    if (isMissionOrchestratorTab) {
      const recommended = MISSION_ORCHESTRATOR_RECOMMENDED_MODELS.filter((id) =>
        availableBuiltIns.has(id)
      );
      const recommendedSet = new Set<string>(recommended);
      return [
        ...recommended,
        ...builtinModels.filter((id) => !recommendedSet.has(id)),
      ];
    }
    return builtinModels;
  }, [builtinModels, isMissionOrchestratorTab]);

  const availableFavoriteModelIds = useMemo(() => {
    const availableModelIds = new Set<string>([
      ...builtinModels,
      ...customModels.map((model) => model.id),
    ]);
    if (isFactoryRouterExcludedMissionTab) {
      for (const routerId of ROUTER_MODEL_IDS) {
        availableModelIds.delete(routerId);
      }
    }
    return resolvedFavoriteModelIds.filter((id) => availableModelIds.has(id));
  }, [
    builtinModels,
    customModels,
    resolvedFavoriteModelIds,
    isFactoryRouterExcludedMissionTab,
  ]);

  const visibleFavoriteModelIds = useMemo(() => {
    const availableFavorites = new Set(availableFavoriteModelIds);
    const favoritesByGroup = new Map<ModelProviderGroup, string[]>();
    const providerOrderedModelIds = [
      ...orderedBuiltInModels,
      ...customModels.map((model) => model.id),
    ];

    for (const modelId of providerOrderedModelIds) {
      if (!availableFavorites.has(modelId)) continue;
      const group = getModelProviderGroup(modelId);
      const rowsForGroup = favoritesByGroup.get(group) ?? [];
      rowsForGroup.push(modelId);
      favoritesByGroup.set(group, rowsForGroup);
    }

    return MODEL_PROVIDER_GROUP_ORDER.flatMap(
      (group) => favoritesByGroup.get(group) ?? []
    );
  }, [availableFavoriteModelIds, customModels, orderedBuiltInModels]);

  const favoriteModelIdSet = useMemo(
    () => new Set(visibleFavoriteModelIds),
    [visibleFavoriteModelIds]
  );

  const newModelIds = useMemo(() => {
    if (!canEditModelList) return [];
    const availableModelIds = new Set<string>([
      ...builtinModels,
      ...customModels.map((model) => model.id),
    ]);
    if (isFactoryRouterExcludedMissionTab) {
      for (const routerId of ROUTER_MODEL_IDS) {
        availableModelIds.delete(routerId);
      }
    }
    return orderedBuiltInModels.filter((id) => {
      if (!availableModelIds.has(id)) return false;
      if (dismissedNewModelIds.has(id)) return false;
      if (favoriteModelIdSet.has(id)) return false;
      return getTuiModelConfig(id).isNew === true;
    });
  }, [
    builtinModels,
    canEditModelList,
    customModels,
    dismissedNewModelIds,
    favoriteModelIdSet,
    isFactoryRouterExcludedMissionTab,
    orderedBuiltInModels,
  ]);

  const newModelIdSet = useMemo(() => new Set(newModelIds), [newModelIds]);

  const showFusionRow =
    !missionMode &&
    selectedTab === 'main' &&
    fusion !== undefined &&
    onFusionSelect !== undefined;
  // While Fusion is active it, not its lead model, is the Main tab's current
  // selection.
  const isFusionCurrent = showFusionRow && fusion?.active === true;
  const fusionLabel = showFusionRow ? getFusionDisplayName() : '';

  const currentModelForTab = useMemo(() => {
    if (selectedTab === 'spec') {
      return hasSpecModel && specModeModel ? specModeModel : currentModel;
    }
    if (selectedTab === 'worker' && missionWorkerModel) {
      return missionWorkerModel;
    }
    if (selectedTab === 'validator' && missionValidatorModel) {
      return missionValidatorModel;
    }
    return currentModel;
  }, [
    selectedTab,
    hasSpecModel,
    specModeModel,
    currentModel,
    missionWorkerModel,
    missionValidatorModel,
  ]);

  // The tab's configured default, resolved the same way as the render-time
  // `selectedDefaultModelId` below (duplicated here because the legacy filter
  // runs earlier in the component). A model an admin or user has explicitly
  // pinned as the default must stay visible where it's expected, not vanish
  // into the collapsed legacy section out from under them — surfacing that
  // staleness is a separate, explicit warning flow, not silent hiding.
  const currentTabDefaultModelId = getTabDefaultModelId(selectedTab, {
    defaultModelId,
    defaultSpecModeModelId,
    defaultMissionOrchestratorModelId,
    defaultMissionWorkerModelId,
    defaultMissionValidatorModelId,
  });

  type ModelRow = {
    type: 'model';
    id: string;
    disabled: boolean;
    section: 'new' | 'favorites' | 'provider' | 'legacy';
    /** Why a Standard row is limited by usage; absent for policy-only rows. */
    usageNote?: string;
  };

  type Row =
    | ModelRow
    | { type: 'option'; id: string; label: string }
    | { type: 'sep' }
    | { type: 'clear-spec-model' }
    // The clear-spec action's main-model sub-line, as its own row: windowed
    // items must render as exactly one physical row each.
    | { type: 'clear-spec-model-detail' }
    | {
        type: 'provider-toggle';
        group: ModelProviderGroup;
        hiddenCount: number;
        expanded: boolean;
      }
    | { type: 'legacy-toggle'; hiddenCount: number; expanded: boolean }
    | { type: 'fusion' }
    | { type: 'header'; label: string };
  type ModelSearchRow = Extract<Row, { type: 'model' | 'option' | 'fusion' }>;

  const standardUsageNote = useMemo(() => {
    if (
      !standardModelAvailability ||
      standardModelAvailability.status === 'available'
    ) {
      return undefined;
    }
    const { status, resetAt } = standardModelAvailability;
    const when = resetAt
      ? formatRelativeTime(resetAt, i18n.language)
      : undefined;
    if (status === 'unavailable') {
      return when
        ? t('common:modelSelector.standardUsageUnavailable', { when })
        : t('common:modelSelector.standardUsageUnavailableNoReset');
    }
    return when
      ? t('common:modelSelector.standardUsageExtraUsage', { when })
      : t('common:modelSelector.standardUsageExtraUsageNoReset');
  }, [standardModelAvailability, i18n.language, t]);

  const applyStandardUsage = useCallback(
    (row: ModelRow): ModelRow => {
      if (
        row.disabled ||
        standardUsageNote === undefined ||
        !isStandardPoolModel(row.id)
      ) {
        return row;
      }
      return {
        ...row,
        disabled: standardModelAvailability?.status === 'unavailable',
        usageNote: standardUsageNote,
      };
    },
    [standardModelAvailability, standardUsageNote]
  );

  const createPolicyModelRow = useCallback(
    (id: string, section: ModelRow['section']): ModelRow | null => {
      if (isRouterModel(id)) {
        if (isFactoryRouterExcludedMissionTab) {
          return null;
        }
        const validation = validateModelAccess(
          id,
          modelPolicy,
          undefined,
          processEnvironment
        );
        return {
          type: 'model' as const,
          id,
          disabled:
            !validation.allowed || !hasAnyAllowedFactoryRouterCandidate(id),
          section,
        };
      }
      const sessionModel = sessionCustomModelsById?.get(id);
      if (sessionModel) {
        return {
          type: 'model' as const,
          id,
          disabled: sessionModel.disabled === true,
          section,
        };
      }
      const customModel = findCustomModel(id, localCustomModelRows);
      const validation = validateModelAccess(
        id,
        modelPolicy,
        customModel,
        processEnvironment
      );
      return {
        type: 'model' as const,
        id,
        disabled: !validation.allowed,
        section,
      };
    },
    [
      isFactoryRouterExcludedMissionTab,
      sessionCustomModelsById,
      localCustomModelRows,
      modelPolicy,
      processEnvironment,
    ]
  );

  const createModelRow = useCallback(
    (id: string, section: ModelRow['section']): ModelRow | null => {
      const row = createPolicyModelRow(id, section);
      return row && applyStandardUsage(row);
    },
    [createPolicyModelRow, applyStandardUsage]
  );

  // Shared by legacy grouping and the legacy warning
  // (resolveLegacyModelSelection), so a model is badged legacy exactly when
  // selecting it offers a switch to a model this tab can actually use.
  const isModelSelectable = useMemo(() => {
    const selectableModelIds = new Set<string>();
    for (const id of orderedBuiltInModels) {
      const row = createPolicyModelRow(id, 'provider');
      if (row && !row.disabled) selectableModelIds.add(id);
    }
    return (id: string) => selectableModelIds.has(id);
  }, [orderedBuiltInModels, createPolicyModelRow]);

  // Models with a newer generation in their line that this tab can actually
  // select (see getAvailableSuccessorModelId). When org policy blocks the
  // latest generation, the newest allowed one stays a regular model instead
  // of being hidden in the legacy section with nothing newer to pick.
  const supersededModelIdSet = useMemo(
    () =>
      new Set(
        orderedBuiltInModels.filter(
          (id) =>
            getAvailableSuccessorModelId(id, isModelSelectable) !== undefined
        )
      ),
    [orderedBuiltInModels, isModelSelectable]
  );

  // Superseded models are excluded from their provider group and instead
  // collapsed into one "Legacy Models" section, unless the model is already
  // favorited, freshly-launched, the tab's current selection, or the tab's
  // configured default — those cases need to stay visible where the user
  // expects to find them.
  const legacyModelIds = useMemo(() => {
    const availableModelIds = new Set<string>([
      ...builtinModels,
      ...customModels.map((model) => model.id),
    ]);
    if (isFactoryRouterExcludedMissionTab) {
      for (const routerId of ROUTER_MODEL_IDS) {
        availableModelIds.delete(routerId);
      }
    }
    return orderedBuiltInModels.filter((id) => {
      if (!availableModelIds.has(id)) return false;
      if (id === currentModelForTab) return false;
      if (id === currentTabDefaultModelId) return false;
      if (favoriteModelIdSet.has(id)) return false;
      if (newModelIdSet.has(id)) return false;
      return supersededModelIdSet.has(id);
    });
  }, [
    builtinModels,
    customModels,
    currentModelForTab,
    currentTabDefaultModelId,
    favoriteModelIdSet,
    isFactoryRouterExcludedMissionTab,
    newModelIdSet,
    orderedBuiltInModels,
    supersededModelIdSet,
  ]);

  const legacyModelIdSet = useMemo(
    () => new Set(legacyModelIds),
    [legacyModelIds]
  );

  const shouldHideDisabledModelRow = useCallback(
    (row: ModelRow): boolean =>
      hideOrgDisabledModels && row.disabled && row.usageNote === undefined,
    [hideOrgDisabledModels]
  );

  // legacyModelIds, filtered down to models that will actually render a row.
  // Org-disabled models are excluded here (when hideOrgDisabledModels is on)
  // so the collapsed toggle's hidden count and the expand-focus target match
  // what pushModelRows will actually show, instead of counting/targeting a
  // row that gets silently dropped.
  const visibleLegacyModelIds = useMemo(
    () =>
      legacyModelIds.filter((id) => {
        const row = createModelRow(id, 'legacy');
        return row !== null && !shouldHideDisabledModelRow(row);
      }),
    [legacyModelIds, createModelRow, shouldHideDisabledModelRow]
  );

  // Provider-grouped rows, hoisted out of the row builder so the
  // expand/collapse keypress handler reads the same grouping (to focus the
  // first newly revealed model on expand).
  const providerGroups = useMemo(() => {
    const grouped = new Map<ModelProviderGroup, ModelRow[]>();
    const providerModelIds = [
      ...orderedBuiltInModels,
      ...customModels.map((model) => model.id),
    ].filter(
      (id) =>
        !favoriteModelIdSet.has(id) &&
        !newModelIdSet.has(id) &&
        !legacyModelIdSet.has(id)
    );

    for (const modelId of providerModelIds) {
      const group = getModelProviderGroup(modelId);
      const row = createModelRow(modelId, 'provider');
      if (!row) continue;
      if (shouldHideDisabledModelRow(row)) {
        continue;
      }
      const rowsForGroup = grouped.get(group) ?? [];
      rowsForGroup.push(row);
      grouped.set(group, rowsForGroup);
    }
    return grouped;
  }, [
    orderedBuiltInModels,
    customModels,
    favoriteModelIdSet,
    newModelIdSet,
    legacyModelIdSet,
    createModelRow,
    shouldHideDisabledModelRow,
  ]);

  const allRows: Row[] = useMemo(() => {
    const items: Row[] = [];
    const shouldShowClearSpecModel =
      selectedTab === 'spec' && hasSpecModel && onClearSpecModel;
    let clearSpecModelInserted = false;

    const pushClearSpecModel = (): void => {
      if (!shouldShowClearSpecModel || clearSpecModelInserted) return;
      items.push({ type: 'clear-spec-model' as const });
      items.push({ type: 'clear-spec-model-detail' as const });
      clearSpecModelInserted = true;
    };

    // Sections each open with a separator, so one must not stack on the
    // separator that follows the additional options.
    const pushSeparator = (): void => {
      if (items.length === 0 || items.at(-1)?.type === 'sep') return;
      items.push({ type: 'sep' as const });
    };

    items.push(
      ...additionalOptions.map((option) => ({
        ...option,
        type: 'option' as const,
      }))
    );
    pushSeparator();

    const pushModelRows = (modelRows: readonly (ModelRow | null)[]): void => {
      for (const row of modelRows) {
        if (!row) continue;
        if (shouldHideDisabledModelRow(row)) {
          continue;
        }
        if (row.id === currentModelForTab) {
          pushClearSpecModel();
        }
        items.push(row);
      }
    };

    const getVisibleProviderRows = (
      group: ModelProviderGroup,
      rowsForGroup: readonly ModelRow[]
    ): {
      rows: readonly ModelRow[];
      hiddenCount: number;
      expanded: boolean;
    } => {
      const expanded = expandedProviderGroups.has(group);
      const collapsedModelCount = getCollapsedModelCount(group);
      if (expanded || rowsForGroup.length <= collapsedModelCount) {
        return { rows: rowsForGroup, hiddenCount: 0, expanded };
      }

      const visibleRows = rowsForGroup.slice(0, collapsedModelCount);
      const currentRowIndex = rowsForGroup.findIndex(
        (row) => row.id === currentModelForTab
      );

      if (currentRowIndex >= collapsedModelCount) {
        visibleRows[collapsedModelCount - 1] = rowsForGroup[currentRowIndex];
      }

      return {
        rows: visibleRows,
        hiddenCount: rowsForGroup.length - visibleRows.length,
        expanded,
      };
    };

    const newRows = newModelIds
      .map((id) => createModelRow(id, 'new'))
      .filter(
        (row): row is ModelRow =>
          row !== null && !shouldHideDisabledModelRow(row)
      );

    const favoriteRows = visibleFavoriteModelIds
      .filter((id) => !newModelIdSet.has(id))
      .map((id) => createModelRow(id, 'favorites'));

    pushClearSpecModel();

    if (newRows.length > 0) {
      pushSeparator();
      items.push({
        type: 'header' as const,
        label: t('common:modelSelector.newModelsHeader'),
      });
      pushModelRows(newRows);
    }

    pushSeparator();
    items.push({
      type: 'header' as const,
      label: t('common:modelSelector.favoritesHeader'),
    });
    pushModelRows(favoriteRows);

    for (const group of MODEL_PROVIDER_GROUP_ORDER) {
      const rowsForGroup = providerGroups.get(group);
      if (!rowsForGroup || rowsForGroup.length === 0) continue;
      pushSeparator();
      items.push({
        type: 'header' as const,
        label:
          group === 'custom'
            ? t('common:modelSelector.customModelsHeader')
            : t('common:modelSelector.providerHeader', {
                provider: MODEL_PROVIDER_GROUP_LABELS[group],
              }),
      });
      const visibleProvider = getVisibleProviderRows(group, rowsForGroup);
      pushModelRows(visibleProvider.rows);
      if (rowsForGroup.length > getCollapsedModelCount(group)) {
        items.push({
          type: 'provider-toggle' as const,
          group,
          hiddenCount: visibleProvider.hiddenCount,
          expanded: visibleProvider.expanded,
        });
      }
    }

    if (visibleLegacyModelIds.length > 0) {
      pushSeparator();
      items.push({
        type: 'header' as const,
        label: t('common:modelSelector.legacyModelsHeader'),
      });
      if (legacySectionExpanded) {
        const legacyRows = visibleLegacyModelIds
          .map((id) => createModelRow(id, 'legacy'))
          .filter((row): row is ModelRow => row !== null);
        pushModelRows(legacyRows);
        items.push({
          type: 'legacy-toggle' as const,
          hiddenCount: 0,
          expanded: true,
        });
      } else {
        items.push({
          type: 'legacy-toggle' as const,
          hiddenCount: visibleLegacyModelIds.length,
          expanded: false,
        });
      }
    }

    if (shouldShowClearSpecModel && !clearSpecModelInserted) {
      pushSeparator();
      pushClearSpecModel();
    }

    return showFusionRow && fusion
      ? insertFusionAfterLead(items, { type: 'fusion' as const })
      : items;
  }, [
    additionalOptions,
    createModelRow,
    expandedProviderGroups,
    newModelIds,
    newModelIdSet,
    visibleLegacyModelIds,
    legacySectionExpanded,
    providerGroups,
    shouldHideDisabledModelRow,
    visibleFavoriteModelIds,
    onClearSpecModel,
    currentModelForTab,
    hasSpecModel,
    selectedTab,
    showFusionRow,
    fusion,
    t,
  ]);

  const currentReasoningEffortForTab = useMemo(() => {
    if (selectedTab === 'worker' && missionWorkerReasoningEffort) {
      return missionWorkerReasoningEffort;
    }
    if (selectedTab === 'validator' && missionValidatorReasoningEffort) {
      return missionValidatorReasoningEffort;
    }
    if (selectedTab === 'spec') {
      return (
        (hasSpecModel ? specModeReasoningEffort : currentReasoningEffort) ??
        ReasoningEffort.None
      );
    }
    return (
      currentReasoningEffort ?? mainReasoningEffort ?? ReasoningEffort.None
    );
  }, [
    selectedTab,
    hasSpecModel,
    currentReasoningEffort,
    mainReasoningEffort,
    specModeReasoningEffort,
    missionWorkerReasoningEffort,
    missionValidatorReasoningEffort,
  ]);

  // Like a current model row, the current Fusion row names its lead's effort.
  const fusionRowLabel = isFusionCurrent
    ? `${fusionLabel} (${getReasoningEffortDisplayName(currentReasoningEffortForTab)})`
    : fusionLabel;

  const maxModelNameWidth = useMemo(() => {
    let max = 0;
    const allModelIds = [
      ...orderedBuiltInModels,
      ...customModels.map((m) => m.id),
    ];
    for (const id of allModelIds) {
      const config = getTuiModelConfig(id);
      let name = config.shortDisplayName;
      if (
        id === currentModelForTab &&
        config.supportedReasoningEfforts.length > 1
      ) {
        name = `${name} (${getReasoningEffortDisplayName(currentReasoningEffortForTab)})`;
      }
      if (config.variantBadge) {
        name = `${name} (${config.variantBadge})`;
      }
      if (name.length > max) max = name.length;
    }
    for (const option of additionalOptions) {
      if (option.label.length > max) max = option.label.length;
    }
    if (showFusionRow && fusionRowLabel.length > max) {
      max = fusionRowLabel.length;
    }
    return max;
  }, [
    showFusionRow,
    fusionRowLabel,
    additionalOptions,
    orderedBuiltInModels,
    customModels,
    currentModelForTab,
    currentReasoningEffortForTab,
  ]);

  // A row can show the NEW badge, the LEGACY badge, both (a freshly-launched
  // model can still be flagged legacy), or neither — and each badge's text
  // width differs. Reserving a single shared column sized to the widest
  // combination — rather than the old per-badge fixed spacer before the
  // multiplier — keeps the multiplier column aligned no matter which badges
  // a given row shows.
  const maxBadgeWidth = useMemo(() => {
    let max = 0;
    const allModelIds = [
      ...orderedBuiltInModels,
      ...customModels.map((m) => m.id),
    ];
    for (const id of allModelIds) {
      const config = getTuiModelConfig(id);
      const newPart = newModelIdSet.has(id)
        ? ` ${config.newBadgeLabel ?? t('common:modelSelector.newBadge')}`
        : '';
      const legacyPart = supersededModelIdSet.has(id)
        ? ` ${t('common:modelSelector.legacyBadge')}`
        : '';
      const width = displayWidth(newPart) + displayWidth(legacyPart);
      if (width > max) max = width;
    }
    return max;
  }, [
    orderedBuiltInModels,
    customModels,
    newModelIdSet,
    supersededModelIdSet,
    t,
  ]);

  const rows: Row[] = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return allRows;

    const getModelSection = (id: string): ModelRow['section'] =>
      favoriteModelIdSet.has(id) ? 'favorites' : 'provider';

    const allModelRows: ModelSearchRow[] = [
      ...additionalOptions.map((option) => ({
        type: 'option' as const,
        id: option.id,
        label: option.label,
      })),
      ...[
        ...orderedBuiltInModels,
        ...customModels.map((customModel) => customModel.id),
      ].flatMap((id) => {
        const row = createModelRow(id, getModelSection(id));
        return row && !shouldHideDisabledModelRow(row) ? [row] : [];
      }),
      ...(showFusionRow && fusion ? [{ type: 'fusion' as const }] : []),
    ];

    const fzf = new Fzf(allModelRows, {
      selector: (row: ModelSearchRow) => {
        if (row.type === 'option') return `${row.id} ${row.label}`;
        if (row.type === 'fusion') return `fusion ${fusionLabel}`;
        const config = getRowModelConfig(row.id);
        return `${row.id} ${config.displayName} ${config.shortDisplayName}`;
      },
    });

    const matches = fzf.find(query).map((result) => result.item);
    const otherMatches = matches.filter((row) => row.type !== 'fusion');
    // A Fusion match without its lead keeps its rank.
    if (
      otherMatches.length === matches.length ||
      !otherMatches.some(isFusionLeadRow)
    ) {
      return matches;
    }
    return insertFusionAfterLead<ModelSearchRow>(otherMatches, {
      type: 'fusion',
    });
  }, [
    allRows,
    additionalOptions,
    searchQuery,
    orderedBuiltInModels,
    customModels,
    favoriteModelIdSet,
    createModelRow,
    shouldHideDisabledModelRow,
    getRowModelConfig,
    showFusionRow,
    fusion,
    fusionLabel,
  ]);

  const isSelectable = (row: Row): boolean => {
    if (row.type === 'sep' || row.type === 'header') return false;
    if (row.type === 'clear-spec-model-detail') return false;
    if (row.type === 'option') return true;
    if (row.type === 'clear-spec-model') return true;
    if (row.type === 'provider-toggle') return true;
    if (row.type === 'legacy-toggle') return true;
    if (row.type === 'fusion') return true;
    if (row.type === 'model') {
      return (
        !row.disabled || row.section === 'favorites' || row.section === 'new'
      );
    }
    return false;
  };

  const getRowKey = (row: Row): string => {
    switch (row.type) {
      case 'model':
        return `model:${row.id}`;
      case 'option':
        return `option:${row.id}`;
      case 'provider-toggle':
        return `provider-toggle:${row.group}`;
      case 'legacy-toggle':
        return 'legacy-toggle';
      case 'fusion':
        return 'fusion';
      case 'clear-spec-model':
        return 'clear-spec-model';
      case 'clear-spec-model-detail':
        return 'clear-spec-model-detail';
      case 'header':
        return `header:${row.label}`;
      case 'sep':
        return 'sep';
      default:
        // Unreachable: the cases above are exhaustive over Row['type'].
        return 'sep';
    }
  };

  // Canonical menu-list selection (CLI-2129). Selection is keyed by row
  // identity, so it survives search/section rebuilds without re-pinning
  // effects; search <-> list focus transitions never move the selection, so
  // the window below is a pure function of which row is selected, never of how
  // focus got there. Switching tabs (epoch) re-anchors the selection to that
  // tab's current model.
  const { selectedIndex, focusedRegion, handleArrow, focusSearch, selectKey } =
    useMenuListSelection({
      rows,
      isSelectable,
      rowKey: getRowKey,
      epoch: selectedTab,
      hasSearchRegion: true,
      anchorKey:
        selectedTab === 'spec' && hasSpecModel && onClearSpecModel
          ? 'clear-spec-model'
          : isFusionCurrent
            ? 'fusion'
            : !currentModelForTab
              ? null
              : additionalOptions.some(
                    (option) => option.id === currentModelForTab
                  )
                ? `option:${currentModelForTab}`
                : `model:${currentModelForTab}`,
    });

  const handleSearchChange = (value: string) => {
    setSearchQuery(cleanPastedText(value));
  };

  // Derive the self-windowed list box from the pane height budget so the picker
  // fits its clamped pane on short terminals instead of rendering a fixed
  // 15-row list that overflows the pane and merges its borders. Falls back to
  // the fixed window when rendered outside a pane (no budget threaded in).
  //
  // The chrome budget must be exact: the list box height is
  // (paneHeight - chromeRows), so any row the chrome renders beyond the
  // budget overflows the pane. The frame clamps the help line to one row; the
  // title, the note and the orchestrator warning banner wrap with terminal
  // width, so their heights are measured rather than assumed.
  const resolvedTitle = title ?? t('common:modelSelector.title');
  const noteText =
    t('common:modelSelector.multiplierNote') +
    (allBuiltInModels.some(
      (modelId) => getTuiModelConfig(modelId).usesUSBasedInference
    )
      ? ` · ${t('common:modelSelector.usBasedInference')}`
      : '');
  const contentWidth = getMenuContentWidth(terminalWidth);
  const titleRows = getWrappedTextRowCount(resolvedTitle, contentWidth);
  const noteRows = getWrappedRowCount(noteText, contentWidth);
  const bannerRows = isOrchestratorModelSelector
    ? getWrappedRowCount(MISSION_ORCHESTRATOR_MODEL_WARNING, contentWidth) + 1
    : 0;
  const chromeRows =
    MODEL_SELECTOR_CHROME_ROWS - 2 + titleRows + noteRows + bannerRows;
  const listRows =
    paneHeight === undefined
      ? STANDARD_MENU_VISIBLE_ROW_COUNT
      : Math.max(
          1,
          Math.min(STANDARD_MENU_VISIBLE_ROW_COUNT, paneHeight - chromeRows)
        );

  const ANCHOR_ROW = listRows;
  const effectiveAnchorRow =
    selectedIndex < listRows ? selectedIndex : ANCHOR_ROW;
  const { windowStart, visibleItems: visibleRows } = getWindowedListSlice({
    items: rows,
    selectedIndex,
    visibleCount: listRows,
    anchorRow: effectiveAnchorRow,
  });

  const toggleProviderGroup = (group: ModelProviderGroup) => {
    setExpandedProviderGroups((previous) => {
      const next = new Set(previous);
      if (next.has(group)) {
        next.delete(group);
      } else {
        next.add(group);
      }
      return next;
    });
  };

  // Dispatches a resolved model id to whichever handler the active tab
  // uses. Factored out of the Enter-key branch so the legacy-model warning
  // can commit "Switch to latest" / "Keep using legacy" through the same
  // path a normal selection takes, instead of duplicating the tab logic.
  const commitModelSelection = useCallback(
    (modelId: string) => {
      if (
        missionMode &&
        onMissionSelect &&
        (selectedTab === 'orchestrator' ||
          selectedTab === 'worker' ||
          selectedTab === 'validator')
      ) {
        onMissionSelect(selectedTab, modelId);
      } else if (selectedTab === 'spec' && onSpecSelect) {
        const parsed = parseUserModelSelection(modelId);
        if (parsed !== undefined) onSpecSelect(parsed);
      } else if (selectedTab === 'spec' && onSpecModeConfig) {
        onSpecModeConfig();
      } else {
        const parsed = parseUserModelSelection(modelId);
        if (parsed !== undefined) onSelect(parsed);
      }
    },
    [
      missionMode,
      onMissionSelect,
      selectedTab,
      onSpecSelect,
      onSpecModeConfig,
      onSelect,
    ]
  );

  const commitSetDefault = useCallback(
    (modelId: string) => {
      const missionTab =
        missionMode &&
        (selectedTab === 'orchestrator' ||
          selectedTab === 'worker' ||
          selectedTab === 'validator')
          ? selectedTab
          : undefined;
      if (missionTab && onSetMissionDefault) {
        void onSetMissionDefault(missionTab, modelId);
        return;
      }
      const handler =
        selectedTab === 'spec' ? onSetSpecAsDefault : onSetAsDefault;
      if (handler) {
        const effort =
          modelId === currentModelForTab
            ? currentReasoningEffortForTab
            : undefined;
        void handler(modelId, effort);
      }
    },
    [
      missionMode,
      selectedTab,
      onSetMissionDefault,
      onSetSpecAsDefault,
      onSetAsDefault,
      currentModelForTab,
      currentReasoningEffortForTab,
    ]
  );

  const requestLegacyAwareCommit = (
    modelId: string,
    action: 'select' | 'set-default'
  ) => {
    const selection = {
      modelId,
      currentModelId:
        action === 'select'
          ? currentModelForTab
          : (getTabDefaultModelId(selectedTab, {
              defaultModelId,
              defaultSpecModeModelId,
              defaultMissionOrchestratorModelId,
              defaultMissionWorkerModelId,
              defaultMissionValidatorModelId,
            }) ?? ''),
      isModelAvailable: isModelSelectable,
    };
    const legacySelection = legacyModels
      ? resolveLegacyModelSelection({
          ...selection,
          legacyModelOverrides: legacyModels.overrides,
        })
      : settingsService.resolveLegacyModelSelection(selection);
    if (legacySelection.needsConfirmation) {
      setPendingLegacySelection({
        modelId,
        replacementModelId: legacySelection.replacementModelId,
        action,
      });
    } else if (action === 'select') {
      commitModelSelection(modelId);
    } else {
      commitSetDefault(modelId);
    }
  };

  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (matchKeyboardChord(event, 'escape')) {
        onCancel();
        return true;
      }

      if (matchKeyboardChord(event, 'tab') && !hideTabs) {
        setSelectedTab((prev) => {
          if (missionMode) {
            if (prev === 'orchestrator') return 'worker';
            if (prev === 'worker') return 'validator';
            return 'orchestrator';
          }
          return prev === 'main' ? 'spec' : 'main';
        });
        return true;
      }

      if (matchKeyboardChord(event, 'enter')) {
        const row = rows[selectedIndex];
        if (!row) return false;

        if (row.type === 'option') {
          onOptionSelect?.(row.id);
        } else if (row.type === 'fusion') {
          onFusionSelect?.();
        } else if (row.type === 'model' && !row.disabled) {
          requestLegacyAwareCommit(row.id, 'select');
        } else if (row.type === 'clear-spec-model' && onClearSpecModel) {
          onClearSpecModel();
        } else if (row.type === 'provider-toggle') {
          if (!row.expanded) {
            // Expansion reveals the group's hidden rows where the toggle sat:
            // focus the first newly revealed selectable model (the toggle
            // itself moves below the expanded group). The collapsed preview
            // swaps its last slot for the current model when that model sits
            // deeper in the group (getVisibleProviderRows), so the first truly
            // hidden row is then at collapsedModelCount - 1, not
            // collapsedModelCount. Collapse needs no selection
            // update: identity-follow keeps the selection on the toggle row.
            const groupRows = providerGroups.get(row.group) ?? [];
            const collapsedModelCount = getCollapsedModelCount(row.group);
            const currentRowIndex = groupRows.findIndex(
              (candidate) => candidate.id === currentModelForTab
            );
            const firstHiddenIndex =
              currentRowIndex >= collapsedModelCount
                ? collapsedModelCount - 1
                : collapsedModelCount;
            const firstRevealed = groupRows
              .slice(firstHiddenIndex)
              .find((candidate) => isSelectable(candidate));
            selectKey(
              firstRevealed
                ? `model:${firstRevealed.id}`
                : `provider-toggle:${row.group}`
            );
          }
          toggleProviderGroup(row.group);
        } else if (row.type === 'legacy-toggle') {
          if (!row.expanded) {
            const firstLegacyId = visibleLegacyModelIds.find((id) => {
              const modelRow = createModelRow(id, 'legacy');
              return modelRow !== null && isSelectable(modelRow);
            });
            selectKey(
              firstLegacyId ? `model:${firstLegacyId}` : 'legacy-toggle'
            );
          } else {
            selectKey('legacy-toggle');
          }
          setLegacySectionExpanded((expanded) => !expanded);
        }
        return true;
      }

      if (matchKeyboardChord(event, 'up-arrow')) {
        handleArrow(-1);
        return true;
      }

      if (matchKeyboardChord(event, 'down-arrow')) {
        handleArrow(1);
        return true;
      }

      const missionTab =
        missionMode &&
        (selectedTab === 'orchestrator' ||
          selectedTab === 'worker' ||
          selectedTab === 'validator')
          ? selectedTab
          : undefined;
      const hasDefaultHandler = missionTab
        ? Boolean(onSetMissionDefault)
        : Boolean(selectedTab === 'spec' ? onSetSpecAsDefault : onSetAsDefault);
      if (
        hasDefaultHandler &&
        focusedRegion === MenuListRegion.List &&
        matchKeyboardChord(event, 'model-selector-set-default')
      ) {
        const row = rows[selectedIndex];
        if (row?.type === 'model' && !row.disabled) {
          requestLegacyAwareCommit(row.id, 'set-default');
        } else if (row?.type === 'fusion') {
          onSetFusionAsDefault?.(
            isFusionCurrent ? currentReasoningEffortForTab : undefined
          );
        }
        return true;
      }

      if (
        canEditModelList &&
        focusedRegion === MenuListRegion.List &&
        matchKeyboardChord(event, 'model-selector-favorite-toggle')
      ) {
        const row = rows[selectedIndex];
        if (
          row?.type === 'model' &&
          (!row.disabled || row.section === 'favorites')
        ) {
          if (row.section === 'favorites') {
            // Unfavoriting removes the row from this section: move the
            // selection to the neighboring favorite rather than following the
            // row down into its provider group. Favoriting from another
            // section needs no selection update: identity-follow keeps the
            // selection on the row as it moves into the favorites section.
            const favoriteRows = rows.filter(
              (candidate): candidate is ModelRow =>
                candidate.type === 'model' && candidate.section === 'favorites'
            );
            const favoriteIndex = favoriteRows.findIndex(
              (favoriteRow) => favoriteRow.id === row.id
            );
            const nextFavorite =
              favoriteRows[favoriteIndex + 1] ??
              favoriteRows[favoriteIndex - 1];
            if (nextFavorite) {
              selectKey(`model:${nextFavorite.id}`);
            } else {
              // Last favorite removed: land on the first selectable row (the
              // unfavorited row is excluded — it drops out of this section and
              // may become non-selectable), not the anchor.
              const firstSelectable = rows.find(
                (candidate) => candidate !== row && isSelectable(candidate)
              );
              selectKey(firstSelectable ? getRowKey(firstSelectable) : null);
            }
          }
          const wasFavorited = favoriteModelIdSet.has(row.id);
          settingsService.toggleModelFavorite(row.id);
          if (!wasFavorited && row.section === 'new') {
            settingsService.dismissNewModel(row.id);
          }
          setSelectorRevision((revision) => revision + 1);
        }
        return true;
      }

      if (
        canEditModelList &&
        focusedRegion === MenuListRegion.List &&
        char?.toLowerCase() === 'x'
      ) {
        const row = rows[selectedIndex];
        if (row?.type === 'model' && row.section === 'new') {
          const newRowsForSection = rows.filter(
            (candidate): candidate is ModelRow =>
              candidate.type === 'model' && candidate.section === 'new'
          );
          const newIndex = newRowsForSection.findIndex(
            (candidate) => candidate.id === row.id
          );
          const nextNew =
            newRowsForSection[newIndex + 1] ?? newRowsForSection[newIndex - 1];
          // Dismissing the last new model follows that model into its
          // provider group (its key is section-independent).
          selectKey(nextNew ? `model:${nextNew.id}` : `model:${row.id}`);
          settingsService.dismissNewModel(row.id);
          setSelectorRevision((revision) => revision + 1);
        }
        return true;
      }

      // From the list, an editing key starts a new search: a character
      // replaces the query and Backspace empties it.
      if (focusedRegion === MenuListRegion.List) {
        if (char) {
          focusSearch();
          setSearchQuery(char);
          return true;
        }
        if (matchKeyboardChord(event, 'delete-previous-character')) {
          focusSearch();
          setSearchQuery('');
          return true;
        }
      }

      return false;
    },
    { layer: KeypressLayer.Navigation, isActive: !pendingLegacySelection }
  );

  const selectedDefaultModelId = getTabDefaultModelId(selectedTab, {
    defaultModelId,
    defaultSpecModeModelId,
    defaultMissionOrchestratorModelId,
    defaultMissionWorkerModelId,
    defaultMissionValidatorModelId,
  });
  const activeMissionDefaultTab = missionMode
    ? selectedTab === 'orchestrator' ||
      selectedTab === 'worker' ||
      selectedTab === 'validator'
      ? selectedTab
      : undefined
    : undefined;
  const activeDefaultHandler = activeMissionDefaultTab
    ? onSetMissionDefault
    : selectedTab === 'spec'
      ? onSetSpecAsDefault
      : onSetAsDefault;
  const focusedRow = rows[selectedIndex];
  const isFocusedNewRow =
    focusedRow?.type === 'model' && focusedRow.section === 'new';
  const listShortcutHelp =
    focusedRegion === MenuListRegion.List
      ? `${canEditModelList ? ' · F favorite' : ''}${activeDefaultHandler ? ' · D set default' : ''}${
          isFocusedNewRow ? t('common:modelSelector.dismissNewHelp') : ''
        }`
      : '';

  if (pendingLegacySelection) {
    const replacementModelId = pendingLegacySelection.replacementModelId;
    const commitPending =
      pendingLegacySelection.action === 'select'
        ? commitModelSelection
        : commitSetDefault;
    return (
      <LegacyModelWarning
        width={terminalWidth}
        legacyModelName={
          getTuiModelConfig(pendingLegacySelection.modelId).shortDisplayName
        }
        replacementModelName={
          getTuiModelConfig(replacementModelId).shortDisplayName
        }
        onSwitchToLatest={() => {
          setPendingLegacySelection(null);
          commitPending(replacementModelId);
        }}
        onKeepUsingLegacy={() => {
          if (legacyModels) {
            legacyModels.acknowledge(pendingLegacySelection.modelId);
          } else {
            settingsService.acknowledgeLegacyModel(
              pendingLegacySelection.modelId
            );
          }
          const targetModelId = pendingLegacySelection.modelId;
          setPendingLegacySelection(null);
          commitPending(targetModelId);
        }}
        onCancel={() => setPendingLegacySelection(null)}
      />
    );
  }

  return (
    <FilterableMenuContainer
      title={resolvedTitle}
      titleBold={false}
      width={hideTabs ? undefined : terminalWidth}
      searchValue={searchQuery}
      onSearchChange={handleSearchChange}
      searchPlaceholder="Filter models..."
      searchFocused={focusedRegion === MenuListRegion.Search}
      shouldIgnoreSearchInput={(event) => {
        const letter = event.char.toLowerCase();
        return (
          focusedRegion === MenuListRegion.List &&
          (letter === 'f' ||
            (Boolean(activeDefaultHandler) && letter === 'd') ||
            (isFocusedNewRow && letter === 'x'))
        );
      }}
      headerRight={
        hideTabs ? undefined : missionMode ? (
          <Box>
            <Text
              color={
                selectedTab === 'orchestrator'
                  ? COLORS.success
                  : COLORS.text.muted
              }
            >
              {selectedTab === 'orchestrator' ? '◉' : '○'}{' '}
              {t('common:missionModelPicker.orchestratorTab')}
            </Text>
            <Text color={COLORS.text.muted}> | </Text>
            <Text
              color={
                selectedTab === 'worker' ? COLORS.success : COLORS.text.muted
              }
            >
              {selectedTab === 'worker' ? '◉' : '○'}{' '}
              {t('common:missionModelPicker.workerTab')}
            </Text>
            <Text color={COLORS.text.muted}> | </Text>
            <Text
              color={
                selectedTab === 'validator' ? COLORS.success : COLORS.text.muted
              }
            >
              {selectedTab === 'validator' ? '◉' : '○'}{' '}
              {t('common:missionModelPicker.validatorTab')}
            </Text>
          </Box>
        ) : (
          <Box>
            <Text
              color={
                selectedTab === 'main' ? COLORS.primary : COLORS.text.muted
              }
            >
              {selectedTab === 'main' ? '◉ Main' : '○ Main'}
            </Text>
            <Text color={COLORS.text.muted}> | </Text>
            <Text
              color={selectedTab === 'spec' ? COLORS.spec : COLORS.text.muted}
            >
              {selectedTab === 'spec' ? '◉ Spec' : '○ Spec'}
            </Text>
          </Box>
        )
      }
      helpText={`Type search · ↑↓ focus list · Enter select${listShortcutHelp}${
        hideTabs ? '' : ' · Tab switch'
      } · Esc cancel`}
      // Let the content region size to the derived list box when a pane budget
      // is threaded in; only enforce the fixed minimum outside a pane. A fixed
      // minimum here would inflate the pane past its budget on short terminals
      // and overflow the frame (border merge).
      minContentHeight={
        paneHeight === undefined
          ? STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT
          : undefined
      }
    >
      {isOrchestratorModelSelector && (
        <>
          {/* Height is measured into the pane chrome budget via
              getWrappedRowCount; keep it wrapped (never clamped). */}
          <Text color={COLORS.warning}>
            {MISSION_ORCHESTRATOR_MODEL_WARNING}
          </Text>
          <Box marginTop={1} />
        </>
      )}

      {/* 1 windowed item = 1 physical row, enforced structurally: every row
          Box is clamped to a single terminal row so wrapped content is clipped
          instead of overflowing the window and swallowing a neighbor. */}
      <Box flexDirection="column" height={listRows}>
        {visibleRows.map((row, i) => {
          const index = windowStart + i;

          if (row.type === 'header') {
            return (
              <Box key={`header-${index}`} height={1} overflow="hidden">
                <Text color={COLORS.text.menuSectionHeader}>{row.label}</Text>
              </Box>
            );
          }

          if (row.type === 'sep') {
            return (
              <Box key={`sep-${index}`} height={1} overflow="hidden">
                <Text>{'\u00A0'}</Text>
              </Box>
            );
          }

          if (row.type === 'clear-spec-model') {
            const isSelected =
              focusedRegion === MenuListRegion.List && index === selectedIndex;
            const color = isSelected
              ? COLORS.text.primary
              : COLORS.text.secondary;

            return (
              <Box key="clear-spec-model" height={1} overflow="hidden">
                <Box width={2}>
                  <Text> </Text>
                </Box>
                <Text bold={isSelected} color={color}>
                  {t('common:modelSelector.clearSpecModel')}
                </Text>
              </Box>
            );
          }

          if (row.type === 'clear-spec-model-detail') {
            const mainModelConfig = getTuiModelConfig(currentModel);
            const mainEffort = mainReasoningEffort ?? ReasoningEffort.None;
            const mainEffortName = getReasoningEffortDisplayName(mainEffort);
            const mainModelDisplay =
              mainModelConfig.supportedReasoningEfforts.length > 1
                ? `${mainModelConfig.shortDisplayName} (${mainEffortName})`
                : mainModelConfig.shortDisplayName;

            return (
              <Box
                key="clear-spec-model-detail"
                paddingLeft={4}
                height={1}
                overflow="hidden"
              >
                <Text color={COLORS.text.muted} wrap="truncate-end">
                  {t('common:modelSelector.mainModelLabel')}
                  <Text color={COLORS.primary}>{mainModelDisplay}</Text>
                </Text>
              </Box>
            );
          }

          if (row.type === 'provider-toggle') {
            const isSelected =
              focusedRegion === MenuListRegion.List && index === selectedIndex;
            const color = isSelected
              ? COLORS.text.primary
              : COLORS.text.secondary;
            const label = row.expanded
              ? t('common:modelSelector.showFewerModels')
              : t('common:modelSelector.showAllModels', {
                  count: row.hiddenCount,
                });

            return (
              <Box
                key={`provider-toggle-${row.group}`}
                height={1}
                overflow="hidden"
              >
                <Box width={2}>
                  <Text> </Text>
                </Box>
                <Text bold={isSelected} color={color}>
                  {label}
                </Text>
              </Box>
            );
          }

          if (row.type === 'legacy-toggle') {
            const isSelected =
              focusedRegion === MenuListRegion.List && index === selectedIndex;
            const color = isSelected
              ? COLORS.text.primary
              : COLORS.text.secondary;
            const label = row.expanded
              ? t('common:modelSelector.hideLegacyModels')
              : t('common:modelSelector.showLegacyModels', {
                  count: row.hiddenCount,
                });

            return (
              <Box key="legacy-toggle" height={1} overflow="hidden">
                <Box width={2}>
                  <Text> </Text>
                </Box>
                <Text bold={isSelected} color={color}>
                  {label}
                </Text>
              </Box>
            );
          }

          if (row.type === 'fusion') {
            // Fusion shows its lead model's rate; its workers bill at their own.
            const fusionLeadMultiplier = getTokenMultiplier(
              FUSION_PRESET.lead.modelId
            );
            const isSelected =
              focusedRegion === MenuListRegion.List && index === selectedIndex;
            const color = isSelected ? COLORS.text.primary : COLORS.text.muted;
            return (
              <Box key="fusion" height={1} overflow="hidden">
                <Box width={2}>
                  <Text color={isFusionCurrent ? COLORS.primary : undefined}>
                    {isFusionCurrent ? '●' : ' '}
                  </Text>
                </Box>
                <Text bold={isSelected} color={color}>
                  {padEndByDisplayWidth(
                    fusionRowLabel,
                    Math.max(maxModelNameWidth, 0)
                  )}
                </Text>
                <Text color={COLORS.warning}>
                  {fusion?.isDefault ? ' ★' : '  '}
                </Text>
                {/* Badge columns, so the multiplier lines up with the models'. */}
                <Text>{' '.repeat(maxBadgeWidth + 2)}</Text>
                {fusionLeadMultiplier !== undefined && (
                  <Text color={COLORS.text.modelMultiplier}>
                    {getMultiplierDisplay(
                      fusionLeadMultiplier,
                      getPromoLabel(FUSION_PRESET.lead.modelId)
                    )}{' '}
                  </Text>
                )}
                <Text color={COLORS.text.muted} wrap="truncate-end">
                  {t('common:modelSelector.fusionDescription', {
                    heavy: getTuiModelConfig(
                      FUSION_PRESET.helpers.heavy.modelId
                    ).shortDisplayName,
                    helper: getTuiModelConfig(
                      FUSION_PRESET.helpers.medium.modelId
                    ).shortDisplayName,
                  })}
                </Text>
              </Box>
            );
          }

          if (row.type === 'option') {
            const isSelected =
              focusedRegion === MenuListRegion.List && index === selectedIndex;
            const isCurrent = row.id === currentModelForTab;
            const color = isSelected ? COLORS.text.primary : COLORS.text.muted;

            return (
              <Box key={row.id} height={1} overflow="hidden">
                <Box width={2}>
                  <Text color={isCurrent ? COLORS.primary : undefined}>
                    {isCurrent ? '●' : ' '}
                  </Text>
                </Box>
                <Text bold={isSelected} color={color}>
                  {padEndByDisplayWidth(row.label, maxModelNameWidth)}
                </Text>
              </Box>
            );
          }

          const model = row.id;
          const isSelected =
            focusedRegion === MenuListRegion.List && index === selectedIndex;
          const isCurrent = model === currentModelForTab && !isFusionCurrent;
          // A Fusion default is saved with its lead as the default model,
          // and the star belongs to the Fusion row then.
          const isDefault =
            model === selectedDefaultModelId &&
            !(showFusionRow && fusion?.isDefault === true);
          const isDisabled = row.disabled;
          const color: string | undefined = isSelected
            ? COLORS.text.primary
            : isDisabled
              ? COLORS.text.muted
              : COLORS.text.muted;

          const config = getRowModelConfig(model);
          let displayName = config.shortDisplayName;

          if (isCurrent && config.supportedReasoningEfforts.length > 1) {
            const effortDisplay = getReasoningEffortDisplayName(
              currentReasoningEffortForTab
            );
            displayName = `${displayName} (${effortDisplay})`;
          }

          if (config.variantBadge) {
            displayName = `${displayName} (${config.variantBadge})`;
          }

          const multiplier = config.modelId
            ? getTokenMultiplier(config.modelId)
            : undefined;
          const promoLabel = config.modelId
            ? getPromoLabel(config.modelId)
            : undefined;

          // A row can carry the NEW badge, the LEGACY badge, both, or
          // neither (see maxBadgeWidth above); the fill span below tops the
          // combination up to the shared column width so the multiplier
          // lines up regardless of which badges this row shows.
          const newBadgeText =
            row.section === 'new'
              ? ` ${config.newBadgeLabel ?? t('common:modelSelector.newBadge')}`
              : '';
          const legacyBadgeText = supersededModelIdSet.has(row.id)
            ? ` ${t('common:modelSelector.legacyBadge')}`
            : '';
          const badgeFillWidth = Math.max(
            0,
            maxBadgeWidth -
              displayWidth(newBadgeText) -
              displayWidth(legacyBadgeText)
          );

          return (
            <Box key={model} height={1} overflow="hidden">
              <Box width={2}>
                <Text color={isCurrent ? COLORS.primary : undefined}>
                  {isCurrent ? '●' : ' '}
                </Text>
              </Box>
              <Text bold={isSelected} color={color}>
                {padEndByDisplayWidth(
                  displayName,
                  Math.max(maxModelNameWidth, 0)
                )}
              </Text>
              <Text color={COLORS.warning}>{isDefault ? ' ★' : '  '}</Text>
              {newBadgeText && (
                <Text color={COLORS.success}>{newBadgeText}</Text>
              )}
              {legacyBadgeText && (
                <Text color={COLORS.text.muted}>{legacyBadgeText}</Text>
              )}
              {badgeFillWidth > 0 && <Text>{' '.repeat(badgeFillWidth)}</Text>}
              {multiplier !== undefined && (
                <Text color={COLORS.text.modelMultiplier}>
                  {'  '}
                  {getMultiplierDisplay(multiplier, promoLabel)}
                </Text>
              )}
              {isRouterModel(model) && (
                <Text color={COLORS.text.modelMultiplier}>
                  {'  '}
                  {t('common:modelSelector.factoryRouterDynamicMultiplier')}
                </Text>
              )}
              {(row.usageNote !== undefined || isDisabled) && (
                <Text color={COLORS.text.muted}>
                  {' '}
                  {row.usageNote ?? t('common:modelSelector.disabledByAdmin')}
                </Text>
              )}
            </Box>
          );
        })}
      </Box>
      <Box marginTop={1}>
        {/* Height is measured into the pane chrome budget via
            getWrappedRowCount; keep it wrapped (never clamped). */}
        <Text color={COLORS.text.muted}>{noteText}</Text>
      </Box>
    </FilterableMenuContainer>
  );
}

// ---------------------------------------------------------------------------
// Exported ModelSelector
// ---------------------------------------------------------------------------
export function ModelSelector(props: ModelSelectorProps) {
  return <ModelSelectorContent {...props} />;
}
