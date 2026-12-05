import { Box, Text } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { getWindowedListSlice } from '@/components/common/getWindowedListSlice';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { plainChar } from '@/keyboard/keyEventMatcher';
import { getRunnableModelIds } from '@/models/availability';
import { getTuiModelConfig } from '@/models/config';
import { useAllModelIds } from '@/models/modelRegistry';
//
import { useMeasuredPaneContent } from '@/panes/PaneContentReportContext';
import { getDroidLoaderSingleton } from '@/services/droids/CustomDroidRegistry';
import { DroidStorageService } from '@/services/droids/DroidStorageService';
import {
  DroidValidator,
  droidToolName,
} from '@/services/droids/DroidValidator';
import { DroidConfig } from '@/services/droids/types';
import { McpServiceEventType } from '@/services/mcp/enums';
import { getMcpService } from '@/services/mcp/McpService';
import { getTUIToolRegistry } from '@/tools/registry';

import type { DroidModel, DroidToolConfig } from '@factory/common/settings';
import type { TFunction } from 'i18next';

const USER_VISIBLE_TOOL_IDS = new Set(
  DroidValidator.getUserSelectableToolIds()
);

interface ToolInfo {
  id: string;
  name: string;
  description: string;
  isMcp?: boolean;
}

const getModelDisplayName = (model: DroidModel, t: TFunction): string => {
  if (model === 'inherit') {
    return t('createDroid.inheritModel');
  }

  const config = getTuiModelConfig(model);
  const base = config?.displayName ?? model;
  if (typeof model === 'string' && model.startsWith('custom:')) {
    return `${base} ${t('createDroid.customSuffix')}`;
  }
  return base;
};

const getModelDescription = (model: DroidModel, t: TFunction): string => {
  if (model === 'inherit') {
    return t('createDroid.inheritDescription');
  }
  return '';
};

interface EditDroidFlowProps {
  droid?: DroidConfig;
  onComplete: () => void;
  onCancel: () => void;
}

type EditMode = 'selectDroid' | 'menu' | 'opening' | 'editTools' | 'editModel';

/** Menu rows for the per-droid action menu mode. */
type EditMenuAction = 'open' | 'editTools' | 'editModel';

const EDIT_MENU_ACTIONS: EditMenuAction[] = ['open', 'editTools', 'editModel'];

/**
 * Selection rows for the edit flow, one set per mode: droids to pick from,
 * the per-droid action menu, the model list, or the individual tool list.
 */
type EditRow =
  | { kind: 'droid'; droid: DroidConfig }
  | { kind: 'action'; id: EditMenuAction }
  | { kind: 'model'; model: DroidModel }
  | { kind: 'tool'; tool: ToolInfo };

export function EditDroidFlow({
  droid,
  onComplete,
  onCancel,
}: EditDroidFlowProps) {
  const { t } = useTranslation('common');
  // Get built-ins + customs in one place
  const MODEL_OPTIONS = useAllModelIds() as DroidModel[];

  const [droids, setDroids] = useState<DroidConfig[]>([]);
  const [selectedDroid, setSelectedDroid] = useState<DroidConfig | null>(
    droid || null
  );
  const [loading, setLoading] = useState(!droid);
  const [mode, setMode] = useState<EditMode>(droid ? 'menu' : 'selectDroid');
  const [error, setError] = useState<string | null>(null);

  // Model state for editModel mode
  const [selectedModel, setSelectedModel] = useState<DroidModel>('inherit');

  // Tools state for editTools mode
  const [useAllTools, setUseAllTools] = useState(true);
  const [selectedTools, setSelectedTools] = useState<Set<string>>(new Set());
  const [toolsScrollOffset, setToolsScrollOffset] = useState(0);
  const visibleToolsCount = 10;

  // Track MCP service reloads to refresh tool list
  const [mcpReloadCount, setMcpReloadCount] = useState(0);

  // Listen for MCP service reloads to refresh tool list and ensure MCP is started
  useEffect(() => {
    const mcpService = getMcpService();

    const handleReloaded = () => {
      setMcpReloadCount((prev) => prev + 1);
    };

    mcpService.on(McpServiceEventType.SERVERS_RELOADED, handleReloaded);

    // Ensure MCP service is started so MCP tools are available
    void mcpService.start().catch(() => {
      // Ignore errors - MCP tools will simply not appear in the list
    });

    return () => {
      mcpService.off(McpServiceEventType.SERVERS_RELOADED, handleReloaded);
    };
  }, []);

  const availableTools = useMemo((): ToolInfo[] => {
    const registry = getTUIToolRegistry();
    const allTools = registry.getAllTools();

    const toolDescriptions: Record<string, string> = {
      LS: 'List directory contents',
      Grep: 'Search in files',
      Glob: 'Find files by pattern',
      Read: 'Read file contents',
      Create: 'Create new files',
      Edit: 'Edit code (mode-aware)',
      Execute: 'Execute shell commands',
      WebSearch: 'Search the web',
      FetchUrl: 'Fetch URL content',
    };

    const result: ToolInfo[] = [];

    // Add built-in tools
    for (const tool of allTools) {
      const id = droidToolName(tool);
      if (USER_VISIBLE_TOOL_IDS.has(id) && !tool.isMcpTool) {
        result.push({
          id,
          name: tool.displayName || id,
          description: toolDescriptions[id] || 'Tool',
          isMcp: false,
        });
      }
    }

    // Add MCP server tools
    for (const tool of allTools) {
      if (tool.mcpIdentity) {
        const id = droidToolName(tool);
        const displayName = tool.displayName || id;
        // Truncate long descriptions to avoid UI issues
        const maxDescLength = 50;
        let desc = tool.description || 'MCP tool';
        if (desc.length > maxDescLength) {
          desc = `${desc.slice(0, maxDescLength - 3)}...`;
        }
        result.push({
          id,
          name: displayName,
          description: desc,
          isMcp: true,
        });
      }
    }

    return result;
  }, [mcpReloadCount]);

  const loadDroids = async () => {
    try {
      const loader = getDroidLoaderSingleton();
      const loadedDroids = await loader.loadAllDroids();
      setDroids(loadedDroids);
      setLoading(false);
    } catch (err) {
      logException(err, 'Failed to load droids for editing');
      onCancel();
    }
  };

  const initToolsStateFromDroid = (d: DroidConfig) => {
    const model = d.metadata.model ?? 'inherit';
    setSelectedModel(model);

    const result = DroidValidator.resolveUserFacingTools({
      tools: d.metadata.tools,
      model,
    });

    // Validate metadata as well to surface invalid model errors prominently.
    // Use the org-policy-aware model list so blocked models are flagged.
    const metaValidation = DroidValidator.validateMetadata(
      d.metadata,
      getRunnableModelIds()
    );

    const combinedErrors = [...metaValidation.errors, ...result.errors];
    setError(combinedErrors.length > 0 ? combinedErrors.join(', ') : null);

    if (result.isFullAccess) {
      setUseAllTools(true);
      setSelectedTools(new Set());
    } else {
      setUseAllTools(false);
      setSelectedTools(new Set(result.userTools));
    }

    setToolsScrollOffset(0);
  };

  const openInEditor = async () => {
    if (!selectedDroid) return;
    try {
      setMode('opening');
      const open = (await import('open')).default;
      await open(selectedDroid.filePath);
      onComplete();
    } catch (err) {
      logException(err, 'Failed to open editor');
      setError(t('editDroid.failedToOpen'));
      setMode('menu');
    }
  };

  const saveModel = async (model: DroidModel) => {
    if (!selectedDroid) return;
    try {
      const storage = new DroidStorageService();
      await storage.updateDroid(
        selectedDroid.metadata.name,
        {
          metadata: {
            model,
          },
        },
        selectedDroid.location
      );
      setError(null);
      onComplete();
    } catch (err) {
      logException(err, 'Failed to update droid model');
      setError(t('editDroid.failedToUpdateModel'));
    }
  };

  const saveTools = async () => {
    if (!selectedDroid) return;
    try {
      const model = selectedDroid.metadata.model ?? 'inherit';
      let toolsToPersist: DroidToolConfig | undefined;

      if (useAllTools) {
        toolsToPersist = undefined;
      } else {
        const selectedList = Array.from(selectedTools);
        if (selectedList.length === 0) {
          setError(t('editDroid.selectAtLeastOneTool'));
          return;
        }

        const normalization = DroidValidator.normalizeTools(
          selectedList,
          model
        );
        if (normalization.errors.length > 0) {
          setError(normalization.errors.join(', '));
          return;
        }

        toolsToPersist = normalization.persisted;
      }

      const storage = new DroidStorageService();
      await storage.updateDroid(
        selectedDroid.metadata.name,
        {
          metadata: {
            tools: toolsToPersist,
          },
        },
        selectedDroid.location
      );
      setError(null);
      onComplete();
    } catch (err) {
      logException(err, 'Failed to update droid tools');
      setError(t('editDroid.failedToUpdateTools'));
    }
  };

  useEffect(() => {
    if (!droid) {
      void loadDroids();
    } else {
      // Initialize state from provided droid
      setSelectedDroid(droid);
      initToolsStateFromDroid(droid);
    }
  }, [droid]);

  // Canonical menu-list selection, one row set per mode. `epoch: mode`
  // re-anchors the selection on every mode change (the old handler's
  // `setSelectedIndex(0)` resets); the editModel mode anchors on the droid's
  // current model (the old `indexOf(selectedModel)` on entry). Space/a toggle
  // tools via onAdditionalKey; `enableCharKeys: false` preserves the old
  // arrow-only navigation (no j/k/q). onIndexChange keeps the editTools
  // scroll window tracking the selection.
  const { selectedIndex, selectedRow } = useMenuListSelection<EditRow>({
    rows:
      mode === 'selectDroid'
        ? droids.map((d): EditRow => ({ kind: 'droid', droid: d }))
        : mode === 'menu'
          ? EDIT_MENU_ACTIONS.map((id): EditRow => ({ kind: 'action', id }))
          : mode === 'editModel'
            ? MODEL_OPTIONS.map((model): EditRow => ({ kind: 'model', model }))
            : mode === 'editTools'
              ? availableTools.map((tool): EditRow => ({ kind: 'tool', tool }))
              : [],
    rowKey: (row) => {
      switch (row.kind) {
        case 'droid':
          return `${row.droid.location}:${row.droid.metadata.name}`;
        case 'action':
          return `action:${row.id}`;
        case 'model':
          return `model:${String(row.model)}`;
        case 'tool':
          return `tool:${row.tool.id}`;
        default: {
          const exhaustiveCheck: never = row;
          return exhaustiveCheck;
        }
      }
    },
    epoch: mode,
    anchorKey: mode === 'editModel' ? `model:${String(selectedModel)}` : null,
    enableCharKeys: false,
    onSelect: (row) => {
      switch (row.kind) {
        case 'droid':
          setSelectedDroid(row.droid);
          initToolsStateFromDroid(row.droid);
          setMode('menu');
          return;
        case 'action':
          if (row.id === 'open') {
            void openInEditor();
          } else {
            if (row.id === 'editTools') {
              setToolsScrollOffset(0);
            }
            setMode(row.id);
          }
          return;
        case 'model':
          void saveModel(row.model);
          return;
        case 'tool':
          void saveTools();
          return;
        default: {
          const exhaustiveCheck: never = row;
          return exhaustiveCheck;
        }
      }
    },
    onCancel: () => {
      if (mode === 'editTools' || mode === 'editModel') {
        setMode('menu');
      } else if (mode === 'menu' || mode === 'selectDroid') {
        onCancel();
      }
    },
    onAdditionalKey: (event) => {
      const char = plainChar(event);
      switch (char) {
        // toggle all
        case 'a':
        case 'A':
          if (mode === 'editTools') {
            const nextValue = !useAllTools;
            setUseAllTools(nextValue);
            if (nextValue) {
              setSelectedTools(new Set());
            }
          }
          return true;
        // toggle single
        case ' ':
          if (
            mode === 'editTools' &&
            !useAllTools &&
            selectedRow?.kind === 'tool'
          ) {
            const tool = selectedRow.tool;
            const newTools = new Set(selectedTools);
            if (newTools.has(tool.id)) newTools.delete(tool.id);
            else newTools.add(tool.id);
            setSelectedTools(newTools);
          }
          return true;
        default:
          return false;
      }
    },
    onIndexChange: (newIndex) => {
      if (mode !== 'editTools' || useAllTools) return;
      if (newIndex < toolsScrollOffset) {
        setToolsScrollOffset(newIndex);
      } else if (newIndex >= toolsScrollOffset + visibleToolsCount) {
        setToolsScrollOffset(newIndex - visibleToolsCount + 1);
      }
    },
  });

  const contentRef = useMeasuredPaneContent();

  if (loading) {
    return (
      <Box
        ref={contentRef}
        flexShrink={0}
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={2}
        paddingY={1}
      >
        <Text color={COLORS.text.muted}>{t('editDroid.loadingDroids')}</Text>
      </Box>
    );
  }

  if (!selectedDroid && droids.length === 0) {
    return (
      <Box
        ref={contentRef}
        flexShrink={0}
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={2}
        paddingY={1}
      >
        <Box flexDirection="column">
          <Text bold>{t('editDroid.title')}</Text>
          <Text color={COLORS.text.muted}>
            {t('editDroid.noDroidsAvailable')}
          </Text>
        </Box>
      </Box>
    );
  }

  if (!selectedDroid || mode === 'selectDroid') {
    // Show droid selector
    return (
      <Box
        ref={contentRef}
        flexShrink={0}
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={2}
        paddingY={1}
      >
        <Box flexDirection="column">
          <Text bold>{t('editDroid.title')}</Text>
          <Text color={COLORS.text.muted}>{t('editDroid.selectToEdit')}</Text>
          <Box marginTop={1} />

          <Box flexDirection="column">
            {droids.map((d, index) => {
              const isSelected = index === selectedIndex;
              const color = isSelected ? COLORS.primary : COLORS.text.primary;
              const locationBadge =
                d.location === 'project'
                  ? t('editDroid.projectBadge')
                  : t('editDroid.personalBadge');

              return (
                <Text key={d.metadata.name} color={color}>
                  {isSelected ? '> ' : '  '}
                  {d.metadata.name} {locationBadge}
                </Text>
              );
            })}
          </Box>

          <Box marginTop={1}>
            <Text color={COLORS.text.muted}>
              {t('editDroid.navigationSelectCancel')}
            </Text>
          </Box>
        </Box>
      </Box>
    );
  }

  if (mode === 'opening') {
    return (
      <Box
        ref={contentRef}
        flexShrink={0}
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={2}
        paddingY={1}
      >
        <Box flexDirection="column">
          <Text bold>{t('editDroid.title')}</Text>
          <Text>
            {t('editDroid.opening', { name: selectedDroid.metadata.name })}
          </Text>
          <Text color={COLORS.text.muted}>
            {t('editDroid.fileLabel', { path: selectedDroid.filePath })}
          </Text>
        </Box>
      </Box>
    );
  }

  if (mode === 'menu') {
    return (
      <Box
        ref={contentRef}
        flexShrink={0}
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={2}
        paddingY={1}
      >
        <Box flexDirection="column">
          <Text bold>{t('editDroid.title')}</Text>
          <Text color={COLORS.text.muted}>
            {selectedDroid.metadata.name} (
            {selectedDroid.location === 'project' ? 'Project' : 'Personal'})
          </Text>
          <Box marginTop={1} />
          {(
            [
              t('editDroid.openInEditor'),
              t('editDroid.editTools'),
              t('editDroid.editModel'),
            ] as const
          ).map((label, idx) => (
            <Text
              key={label}
              color={
                selectedIndex === idx ? COLORS.primary : COLORS.text.primary
              }
            >
              {selectedIndex === idx ? '> ' : '  '}
              {label}
            </Text>
          ))}
          {error && (
            <Box marginTop={1}>
              <Text color={COLORS.error}>
                {t('editDroid.errorPrefix', { error })}
              </Text>
            </Box>
          )}
          <Box marginTop={1}>
            <Text color={COLORS.text.muted}>
              {t('editDroid.navigationSelectBack')}
            </Text>
          </Box>
        </Box>
      </Box>
    );
  }

  if (mode === 'editTools') {
    const visibleTools = availableTools.slice(
      toolsScrollOffset,
      toolsScrollOffset + visibleToolsCount
    );

    // Find the index where MCP tools start
    const firstMcpIndex = availableTools.findIndex((tool) => tool.isMcp);
    const hasMcpTools = firstMcpIndex !== -1;

    return (
      <Box
        ref={contentRef}
        flexShrink={0}
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={2}
        paddingY={1}
      >
        <Box flexDirection="column">
          <Text bold>{t('editDroid.editToolsTitle')}</Text>
          <Text color={COLORS.text.muted}>{selectedDroid.metadata.name}</Text>
          <Box marginTop={1} />

          <Text color={useAllTools ? COLORS.primary : COLORS.text.primary}>
            [{useAllTools ? '✓' : ' '}] {t('editDroid.allToolsToggle')}
          </Text>

          {!useAllTools && (
            <>
              <Box marginTop={1} />
              <Text color={COLORS.text.muted}>
                {t('editDroid.selectIndividualTools')}
              </Text>

              {toolsScrollOffset > 0 && (
                <Text color={COLORS.text.muted}>
                  {t('editDroid.moreAbove')}
                </Text>
              )}

              {visibleTools.map((tool, index) => {
                const actualIndex = toolsScrollOffset + index;
                const isSelected = selectedTools.has(tool.id);
                const isCurrent = actualIndex === selectedIndex;

                // Show section headers
                const showBuiltInHeader = actualIndex === 0;
                const showMcpHeader =
                  hasMcpTools && actualIndex === firstMcpIndex;

                return (
                  <Box key={tool.id} flexDirection="column">
                    {showBuiltInHeader && (
                      <Text color={COLORS.text.muted}>
                        {t('editDroid.builtInTools')}
                      </Text>
                    )}
                    {showMcpHeader && (
                      <>
                        <Box marginTop={1} />
                        <Text color={COLORS.text.muted}>
                          {t('editDroid.mcpTools')}
                        </Text>
                      </>
                    )}
                    <Text
                      color={isCurrent ? COLORS.primary : COLORS.text.primary}
                    >
                      {isCurrent ? '> ' : '  '}[{isSelected ? '✓' : ' '}]{' '}
                      {tool.name}
                      <Text color={COLORS.text.muted}>
                        {' '}
                        - {tool.description}
                      </Text>
                    </Text>
                  </Box>
                );
              })}

              {toolsScrollOffset + visibleToolsCount <
                availableTools.length && (
                <Text color={COLORS.text.muted}>
                  {t('editDroid.moreBelow')}
                </Text>
              )}

              <Box marginTop={1} />
              <Text color={COLORS.text.muted}>
                {t('editDroid.toolsSelectedCount', {
                  count: selectedTools.size,
                  suffix: selectedTools.size !== 1 ? 's' : '',
                })}
              </Text>
            </>
          )}

          {error && (
            <Box marginTop={1}>
              <Text color={COLORS.error}>
                {t('editDroid.errorPrefix', { error })}
              </Text>
            </Box>
          )}

          <Box marginTop={1}>
            <Text color={COLORS.text.muted}>
              {!useAllTools
                ? t('editDroid.toolsHintIndividual')
                : t('editDroid.toolsHintAll')}
            </Text>
          </Box>
        </Box>
      </Box>
    );
  }

  if (mode === 'editModel') {
    return (
      <Box
        ref={contentRef}
        flexShrink={0}
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={2}
        paddingY={1}
      >
        <Box flexDirection="column">
          <Text bold>{t('editDroid.editModelTitle')}</Text>
          <Text color={COLORS.text.muted}>{selectedDroid.metadata.name}</Text>
          <Box marginTop={1} />

          {(() => {
            const VISIBLE_COUNT = 10;
            const { windowStart, visibleItems, padCount } =
              getWindowedListSlice({
                items: MODEL_OPTIONS,
                selectedIndex,
                visibleCount: VISIBLE_COUNT,
                anchorRow: 7,
              });
            const selectedModel_ = MODEL_OPTIONS[selectedIndex];
            const selectedDescription = selectedModel_
              ? getModelDescription(selectedModel_, t)
              : '';

            return (
              <>
                <Box flexDirection="column" height={VISIBLE_COUNT}>
                  {visibleItems.map((model, visibleIdx) => {
                    const globalIndex = windowStart + visibleIdx;
                    const isCurrent = globalIndex === selectedIndex;
                    const isChosen = model === selectedModel;
                    const label = getModelDisplayName(model, t);

                    return (
                      <Text
                        key={model}
                        color={isCurrent ? COLORS.primary : COLORS.text.primary}
                      >
                        {isCurrent ? '> ' : '  '}[{isChosen ? '✓' : ' '}]{' '}
                        {label}
                      </Text>
                    );
                  })}
                  {Array.from({ length: padCount }).map((_, i) => (
                    <Box key={`pad-${i}`} height={1}>
                      <Text> </Text>
                    </Box>
                  ))}
                </Box>
                {/* Always one row, so moving onto or off a described model
                    keeps the pane height steady. */}
                <Text color={COLORS.text.muted}>
                  {selectedDescription ? `    ${selectedDescription}` : ' '}
                </Text>
              </>
            );
          })()}

          <Box marginTop={1}>
            <Text color={COLORS.text.muted}>
              {t('editDroid.navigationSaveBack')}
            </Text>
          </Box>
        </Box>
      </Box>
    );
  }

  return null;
}
