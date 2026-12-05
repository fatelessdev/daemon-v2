import { Box, Text } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { generateDroidCliTool } from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { DroidLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { ChatInput } from '@/components/chat/ChatInput';
import { NO_CHAT_INPUT_NAVIGATION } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { getWindowedListSlice } from '@/components/common/getWindowedListSlice';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { plainChar } from '@/keyboard/keyEventMatcher';
import { useAvailableModels } from '@/models/availability';
import { getTuiModelConfig } from '@/models/config';
import { listCustomModelIds, useAllModelIds } from '@/models/modelRegistry';
//
import { useMeasuredPaneContent } from '@/panes/PaneContentReportContext';
import { DroidStorageService } from '@/services/droids/DroidStorageService';
import {
  DroidValidator,
  droidToolName,
} from '@/services/droids/DroidValidator';
import { McpServiceEventType } from '@/services/mcp/enums';
import { getMcpService } from '@/services/mcp/McpService';
import { getTUIToolRegistry } from '@/tools/registry';
import { CliClientToolDependencies } from '@/tools/types';

import type {
  DroidMetadata,
  DroidModel,
  DroidToolConfig,
} from '@factory/common/settings';
import type { TFunction } from 'i18next';

/**
 * Join the canonical single-flight TUI hydration before a registry read. The
 * hydrator is imported lazily so this flow states its dependency without
 * pulling `@/tools/tui` into the eager import graph.
 */
async function ensureTuiToolCatalogReady(): Promise<void> {
  const { ensureTuiToolsReady } = await import('@/tools/tui');
  await ensureTuiToolsReady();
}

const USER_SELECTABLE_TOOL_IDS = DroidValidator.getUserSelectableToolIds();
const USER_SELECTABLE_TOOL_SET = new Set(USER_SELECTABLE_TOOL_IDS);

interface ToolInfo {
  id: string;
  name: string;
  description: string;
  isMcp?: boolean;
}

type CreationStep =
  | 'location'
  | 'method'
  | 'describe'
  | 'generating'
  | 'identifier'
  | 'systemPrompt'
  | 'metaDescription'
  | 'model'
  | 'tools'
  | 'toolsAdvanced'
  | 'review';

type CreationMethod = 'generate' | 'manual';

/** A rendered line of the model step: a section header, a spacer, or a model. */
type ModelStepRow =
  | { kind: 'header'; label: string }
  | { kind: 'spacer' }
  | { kind: 'model'; model: DroidModel; index: number };

const MODEL_STEP_VISIBLE_ROWS = 10;

interface CreateDroidFlowProps {
  onComplete: () => void;
  onCancel: () => void;
}

const LOCATION_OPTIONS: DroidLocation[] = [
  DroidLocation.Project,
  DroidLocation.Personal,
];
const METHOD_OPTIONS: CreationMethod[] = ['generate', 'manual'];
const TOOL_CATEGORY_IDS = ['all', 'read-only', 'edit', 'execute'] as const;
/** Pseudo-category row id appended after the real categories on the tools step. */
const ADVANCED_TOOLS_ROW_ID = 'advanced';

/**
 * Selection rows for the creation wizard, one set per step: the step's menu
 * entries for list steps, a single confirm row for the review step, and no
 * rows for the text-input / generating steps.
 */
type CreateFlowRow =
  | { kind: 'location'; location: DroidLocation }
  | { kind: 'method'; method: CreationMethod }
  | { kind: 'model'; model: DroidModel }
  | { kind: 'toolCategory'; id: string }
  | { kind: 'tool'; tool: ToolInfo }
  | { kind: 'confirm' };

function createFlowRowKey(row: CreateFlowRow): string {
  switch (row.kind) {
    case 'location':
      return `location:${row.location}`;
    case 'method':
      return `method:${row.method}`;
    case 'model':
      return `model:${String(row.model)}`;
    case 'toolCategory':
      return `category:${row.id}`;
    case 'tool':
      return `tool:${row.tool.id}`;
    case 'confirm':
      return 'confirm';
    default: {
      const exhaustiveCheck: never = row;
      return exhaustiveCheck;
    }
  }
}

interface GenerateDroidResult {
  identifier: string;
  description: string;
  systemPrompt: string;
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

export function CreateDroidFlow({
  onComplete,
  onCancel,
}: CreateDroidFlowProps) {
  const { t } = useTranslation('common');
  // Get built-ins + customs in one place
  const MODEL_OPTIONS = useAllModelIds() as DroidModel[];
  const builtinModels = useAvailableModels();
  const firstCustomIndex = useMemo(
    () =>
      MODEL_OPTIONS.findIndex(
        (m) => typeof m === 'string' && (m as string).startsWith('custom:')
      ),
    [MODEL_OPTIONS]
  );

  const [currentStep, setCurrentStep] = useState<CreationStep>('location');
  const [selectedLocation, setSelectedLocation] = useState<DroidLocation>(
    DroidLocation.Project
  );
  const [_selectedMethod, setSelectedMethod] =
    useState<CreationMethod>('generate');
  const [description, setDescription] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [systemPrompt, setSystemPrompt] = useState('');
  const [selectedModel, setSelectedModel] = useState<DroidModel>('inherit');
  const [selectedTools, setSelectedTools] = useState<Set<string>>(new Set());
  const [useAllTools, setUseAllTools] = useState(true);
  const [selectedCategories, setSelectedCategories] = useState<Set<string>>(
    new Set(['all'])
  );
  const [showAdvancedTools, setShowAdvancedTools] = useState(false);
  // Anchor for the tools step when returning from the advanced tools screen
  // via 'b' (the old handler's `setSelectedIndex(4)`); null = first category.
  const [toolsAnchor, setToolsAnchor] = useState<string | null>(null);
  const [isInputting, setIsInputting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toolsScrollOffset, setToolsScrollOffset] = useState(0);
  const [toolsReady, setToolsReady] = useState(false);
  // Track MCP service reloads to refresh tool list
  const [mcpReloadCount, setMcpReloadCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void ensureTuiToolCatalogReady()
      .then(() => {
        if (!cancelled) {
          setToolsReady(true);
        }
      })
      .catch((toolsReadyError) => {
        logException(
          toolsReadyError,
          '[CreateDroidFlow] Failed to hydrate tool catalog'
        );
      });
    return () => {
      cancelled = true;
    };
  }, []);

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

  // Get available tools from registry (built-in + MCP)
  const availableTools = useMemo((): ToolInfo[] => {
    if (!toolsReady) return [];

    const registry = getTUIToolRegistry();
    const allTools = registry.getAllTools();

    // Map of tool definitions to get descriptions for built-in tools
    const toolDescriptions: Record<string, string> = {
      Read: t('createDroid.toolDesc.read'),
      LS: t('createDroid.toolDesc.ls'),
      Grep: t('createDroid.toolDesc.grep'),
      Glob: t('createDroid.toolDesc.glob'),
      Create: t('createDroid.toolDesc.create'),
      Edit: t('createDroid.toolDesc.edit'),
      Execute: t('createDroid.toolDesc.execute'),
      WebSearch: t('createDroid.toolDesc.webSearch'),
      FetchUrl: t('createDroid.toolDesc.fetchUrl'),
    };

    const result: ToolInfo[] = [];

    // Add built-in tools
    for (const tool of allTools) {
      const id = droidToolName(tool);
      if (USER_SELECTABLE_TOOL_SET.has(id) && !tool.isMcpTool) {
        result.push({
          id,
          name: tool.displayName || id,
          description: toolDescriptions[id] || t('createDroid.toolFallback'),
          isMcp: false,
        });
      }
    }

    // Add MCP server tools
    for (const tool of allTools) {
      if (tool.mcpIdentity) {
        const id = droidToolName(tool);
        // MCP display names are like "[MCP] serverName:toolName"
        // Extract a cleaner name for display
        const displayName = tool.displayName || id;
        // Truncate long descriptions to avoid UI issues
        const maxDescLength = 50;
        let desc = tool.description || t('createDroid.mcpToolFallback');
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
  }, [mcpReloadCount, t, toolsReady]);

  const visibleToolsCount = 10; // Number of tools visible at once

  // Helper function to get tools for a category
  const getToolsForCategory = (category: string): Set<string> => {
    switch (category) {
      case 'all':
        return new Set(availableTools.map((tool) => tool.id));
      case 'edit':
        return new Set(['Create', 'Edit']);
      case 'execute':
        return new Set(['Execute']);
      default:
        return new Set();
    }
  };

  const handleLocationSelect = (location: DroidLocation) => {
    setSelectedLocation(location);
    setCurrentStep('method');
  };

  const handleMethodSelect = (method: CreationMethod) => {
    setSelectedMethod(method);

    if (method === 'generate') {
      setCurrentStep('describe');
    } else {
      setCurrentStep('identifier');
    }
    setIsInputting(true);
  };

  const handleGenerateFromDescription = async (rawDescription?: string) => {
    const effectiveDescription = (rawDescription ?? description).trim();
    setDescription(effectiveDescription);

    if (effectiveDescription.length < 10) {
      setError(t('createDroid.descriptionTooShort'));
      setCurrentStep('describe');
      setIsInputting(true);
      return;
    }

    setCurrentStep('generating');
    setIsInputting(false);
    setError(null);

    try {
      await ensureTuiToolCatalogReady();
      const registry = getTUIToolRegistry();
      const executor = registry.getExecutor(generateDroidCliTool.id);

      if (!executor) {
        throw new MetaError(t('createDroid.generateToolNotRegistered'));
      }

      // Execute the tool
      const abortController = new AbortController();
      const generator = executor.execute(
        { abortSignal: abortController.signal } as CliClientToolDependencies,
        { description: effectiveDescription, location: selectedLocation }
      );

      // Get the result
      let result: GenerateDroidResult | null = null;
      for await (const feedback of generator) {
        if (feedback.type === DraftToolFeedbackType.Result) {
          if ('isError' in feedback && feedback.isError) {
            throw new MetaError(
              ('userError' in feedback && feedback.userError) ||
                t('createDroid.generationFailed')
            );
          } else if ('value' in feedback && feedback.value) {
            result = feedback.value as GenerateDroidResult;
          }
        }
      }

      if (!result) {
        throw new MetaError(t('createDroid.noResultFromGeneration'));
      }

      // Populate form fields with generated values
      setIdentifier(result.identifier);
      setDescription(result.description);
      setSystemPrompt(result.systemPrompt);
      setUseAllTools(true);
      setSelectedTools(new Set());
      setSelectedModel('inherit');

      // The model step anchors on selectedModel ('inherit'), so the selection
      // lands on the same row the old setSelectedIndex(indexOf(...)) picked.
      setCurrentStep('model');
    } catch (err) {
      logException(err, 'Failed to generate droid');
      const errorMessage =
        err instanceof Error ? err.message : t('createDroid.failedToGenerate');
      setError(errorMessage);
      setCurrentStep('describe');
      setIsInputting(true);
    }
  };

  const handleSaveDroid = async () => {
    try {
      const effectiveModel: DroidModel = selectedModel;

      let toolsToPersist: DroidToolConfig | undefined;

      if (!useAllTools) {
        const selectedReadOnlyCategory =
          selectedCategories.size === 1 && selectedCategories.has('read-only');

        if (selectedReadOnlyCategory) {
          toolsToPersist = 'read-only';
        } else if (selectedTools.size === 0) {
          setError(t('createDroid.selectAtLeastOneTool'));
          return;
        } else {
          const normalization = DroidValidator.normalizeTools(
            Array.from(selectedTools),
            effectiveModel
          );

          if (normalization.errors.length > 0) {
            setError(normalization.errors.join(', '));
            return;
          }

          toolsToPersist = normalization.persisted;
        }
      }

      const metadata: DroidMetadata = {
        name: identifier,
        description: description || undefined,
        model: effectiveModel,
        tools: useAllTools ? undefined : toolsToPersist,
      };

      // The saved custom models are read now, not when the picker loaded: one
      // removed from settings since then is no longer a model to save.
      const validation = DroidValidator.validateMetadata(metadata, [
        ...builtinModels,
        ...listCustomModelIds(),
      ]);

      if (!validation.valid) {
        setError(validation.errors.join(', '));
        return;
      }

      setError(null);

      const storage = new DroidStorageService();
      await storage.createDroid(
        identifier,
        systemPrompt,
        {
          description: description || undefined,
          model: effectiveModel,
          tools: useAllTools ? undefined : toolsToPersist,
        },
        selectedLocation
      );

      onComplete();
    } catch (err) {
      logException(err, 'Failed to save droid');
      setError(t('createDroid.failedToSave'));
    }
  };

  // 'b' goes back from the advanced tools list to the tools step, landing on
  // the Advanced Options row (the old handler's `setSelectedIndex(4)`).
  const handleBackFromAdvancedTools = () => {
    if (currentStep !== 'toolsAdvanced') return;
    setToolsAnchor(`category:${ADVANCED_TOOLS_ROW_ID}`);
    setCurrentStep('tools');
    setShowAdvancedTools(false);
    // Clear categories when coming back from advanced
    setSelectedCategories(new Set());
  };

  // Canonical menu-list selection for the wizard. One row set per step;
  // `epoch: currentStep` re-anchors the selection on every step change (the
  // old handler's `setSelectedIndex(0)` calls). The model step anchors on the
  // currently selected model. While a ChatInput owns text entry (isInputting)
  // the hook's keybindings are inactive so every key reaches the input.
  // `enableCharKeys: false` preserves the old arrow-only navigation (no
  // j/k/q). Space and b/B toggle/back via onAdditionalKey; onIndexChange keeps
  // the advanced-tools scroll window tracking the selection.
  const { selectedIndex, selectedRow, selectKey } =
    useMenuListSelection<CreateFlowRow>({
      rows: ((): CreateFlowRow[] => {
        switch (currentStep) {
          case 'location':
            return LOCATION_OPTIONS.map((location): CreateFlowRow => ({
              kind: 'location',
              location,
            }));
          case 'method':
            return METHOD_OPTIONS.map((method): CreateFlowRow => ({
              kind: 'method',
              method,
            }));
          case 'model':
            return MODEL_OPTIONS.map((model): CreateFlowRow => ({
              kind: 'model',
              model,
            }));
          case 'tools':
            return [
              ...TOOL_CATEGORY_IDS.map((id): CreateFlowRow => ({
                kind: 'toolCategory',
                id,
              })),
              { kind: 'toolCategory', id: ADVANCED_TOOLS_ROW_ID },
            ];
          case 'toolsAdvanced':
            return availableTools.map((tool): CreateFlowRow => ({
              kind: 'tool',
              tool,
            }));
          case 'review':
            return [{ kind: 'confirm' }];
          default:
            return [];
        }
      })(),
      rowKey: createFlowRowKey,
      epoch: currentStep,
      anchorKey:
        currentStep === 'model'
          ? `model:${String(selectedModel)}`
          : currentStep === 'tools'
            ? toolsAnchor
            : null,
      isActive: !isInputting,
      enableCharKeys: false,
      onSelect: (row) => {
        switch (row.kind) {
          case 'location':
            handleLocationSelect(row.location);
            return;
          case 'method':
            handleMethodSelect(row.method);
            return;
          case 'model':
            setSelectedModel(row.model);
            setToolsAnchor(null);
            setCurrentStep('tools');
            setToolsScrollOffset(0);
            return;
          case 'toolCategory': {
            if (row.id === ADVANCED_TOOLS_ROW_ID) {
              // User selected Advanced Options
              setCurrentStep('toolsAdvanced');
              setToolsScrollOffset(0);
              setShowAdvancedTools(true);
              setUseAllTools(false);
              setSelectedCategories(new Set());
              return;
            }
            // Pressing enter on a category - go to review
            // Combine all selected category tools
            if (selectedCategories.has('all')) {
              setUseAllTools(true);
              setSelectedTools(new Set());
            } else if (
              selectedCategories.size === 1 &&
              selectedCategories.has('read-only')
            ) {
              setUseAllTools(false);
              setSelectedTools(new Set());
            } else if (selectedCategories.size > 0) {
              setUseAllTools(false);
              const combinedTools = new Set<string>();
              for (const cat of selectedCategories) {
                const categoryTools = getToolsForCategory(cat);
                categoryTools.forEach((tool) => combinedTools.add(tool));
              }
              setSelectedTools(combinedTools);
            } else {
              // No categories selected, treat as no tools
              setUseAllTools(false);
              setSelectedTools(new Set());
            }
            setCurrentStep('review');
            return;
          }
          case 'tool':
            // Enter anywhere in the advanced list finishes tool selection.
            setCurrentStep('review');
            return;
          case 'confirm':
            void handleSaveDroid();
            return;
          default: {
            const exhaustiveCheck: never = row;
            return exhaustiveCheck;
          }
        }
      },
      onCancel: () => {
        switch (currentStep) {
          case 'location':
            onCancel();
            return;
          case 'method':
            setCurrentStep('location');
            return;
          case 'identifier':
          case 'describe':
            setCurrentStep('method');
            return;
          case 'systemPrompt':
            setCurrentStep('identifier');
            setIsInputting(true);
            return;
          case 'metaDescription':
            setCurrentStep('systemPrompt');
            setIsInputting(true);
            return;
          case 'model':
            setCurrentStep('metaDescription');
            setIsInputting(true);
            return;
          case 'tools':
            setToolsAnchor(null);
            setCurrentStep('metaDescription');
            setIsInputting(true);
            return;
          case 'review':
            setToolsAnchor(null);
            setCurrentStep('tools');
            return;
          case 'toolsAdvanced':
            // The old handler reset the highlight to the top on Esc here.
            selectKey(null);
            break;
          default:
          // 'generating': nothing to go back to.
        }
      },
      onAdditionalKey: (event) => {
        const char = plainChar(event);
        if (char === 'b' || char === 'B') {
          handleBackFromAdvancedTools();
          return true;
        }
        if (char !== ' ') return false;
        // Space toggles tool (category) selection
        if (currentStep === 'tools') {
          if (
            selectedRow?.kind === 'toolCategory' &&
            selectedRow.id !== ADVANCED_TOOLS_ROW_ID
          ) {
            const category = selectedRow.id;
            const newCategories = new Set(selectedCategories);

            if (category === 'all' || category === 'read-only') {
              const wasSelected = newCategories.has(category);
              newCategories.clear();
              if (!wasSelected) {
                newCategories.add(category);
              }
            } else {
              // Explicit tool categories cannot be combined with policy modes.
              newCategories.delete('all');
              newCategories.delete('read-only');

              if (newCategories.has(category)) {
                newCategories.delete(category);
              } else {
                newCategories.add(category);
              }
            }

            setSelectedCategories(newCategories);
          }
        } else if (
          currentStep === 'toolsAdvanced' &&
          selectedRow?.kind === 'tool'
        ) {
          const tool = selectedRow.tool;
          const newTools = new Set(selectedTools);
          if (newTools.has(tool.id)) {
            newTools.delete(tool.id);
          } else {
            newTools.add(tool.id);
          }
          setSelectedTools(newTools);
        }
        return true;
      },
      onIndexChange: (newIndex) => {
        if (currentStep !== 'toolsAdvanced') return;
        // Adjust scroll if needed
        if (newIndex < toolsScrollOffset) {
          setToolsScrollOffset(newIndex);
        } else if (newIndex >= toolsScrollOffset + visibleToolsCount) {
          setToolsScrollOffset(newIndex - visibleToolsCount + 1);
        }
      },
    });

  const renderLocationStep = () => (
    <Box flexDirection="column">
      <Text bold>{t('createDroid.title')}</Text>
      <Text color={COLORS.text.muted}>{t('createDroid.chooseLocation')}</Text>
      <Box marginTop={1} />

      <Box flexDirection="column">
        <Text
          color={selectedIndex === 0 ? COLORS.primary : COLORS.text.primary}
        >
          {selectedIndex === 0 ? '> ' : '  '}
          {t('createDroid.projectOption')}
        </Text>
        <Text
          color={selectedIndex === 1 ? COLORS.primary : COLORS.text.primary}
        >
          {selectedIndex === 1 ? '> ' : '  '}
          {t('createDroid.personalOption')}
        </Text>
      </Box>

      <Box marginTop={1}>
        <Text color={COLORS.text.muted}>
          {t('createDroid.navigationSelectCancel')}
        </Text>
      </Box>
    </Box>
  );

  const renderMethodStep = () => (
    <Box flexDirection="column">
      <Text bold>{t('createDroid.title')}</Text>
      <Text color={COLORS.text.muted}>{t('createDroid.methodTitle')}</Text>
      <Box marginTop={1} />

      <Box flexDirection="column">
        <Text
          color={selectedIndex === 0 ? COLORS.primary : COLORS.text.primary}
        >
          {selectedIndex === 0 ? '> ' : '  '}
          {t('createDroid.generateOption')}
        </Text>
        <Text
          color={selectedIndex === 1 ? COLORS.primary : COLORS.text.primary}
        >
          {selectedIndex === 1 ? '> ' : '  '}
          {t('createDroid.manualOption')}
        </Text>
      </Box>

      <Box marginTop={1}>
        <Text color={COLORS.text.muted}>
          {t('createDroid.navigationSelectBack')}
        </Text>
      </Box>
    </Box>
  );

  const renderDescribeStep = () => (
    <Box flexDirection="column">
      <Text bold>{t('createDroid.title')}</Text>
      <Text color={COLORS.text.muted}>{t('createDroid.describeTitle')}</Text>
      <Text color={COLORS.text.muted}>{t('createDroid.describeHint')}</Text>
      <Box marginTop={1} />

      <ChatInput
        placeholder={t('createDroid.describePlaceholder')}
        isFocused={isInputting}
        disableSlashCommands
        disableFileSuggestions
        navigation={NO_CHAT_INPUT_NAVIGATION}
        onSubmit={(text) => {
          const trimmed = text.trim();
          setIsInputting(false);
          void handleGenerateFromDescription(trimmed);
        }}
        onEscape={() => {
          setIsInputting(false);
          setCurrentStep('method');
          setDescription('');
        }}
        width={80}
      />

      {error && (
        <Box marginTop={1}>
          <Text color={COLORS.error}>
            {t('createDroid.errorPrefix', { error })}
          </Text>
        </Box>
      )}

      <Box marginTop={1}>
        <Text color={COLORS.text.muted}>{t('createDroid.generateHint')}</Text>
      </Box>
    </Box>
  );

  const renderGeneratingStep = () => (
    <Box flexDirection="column">
      <Text bold>{t('createDroid.title')}</Text>
      <Text color={COLORS.text.muted}>{t('createDroid.describeTitle')}</Text>
      <Text color={COLORS.text.muted}>{t('createDroid.describeHint')}</Text>
      <Box marginTop={1} />

      <Text color={COLORS.primary}>{t('createDroid.generating')}</Text>
    </Box>
  );

  const renderIdentifierStep = () => (
    <Box flexDirection="column">
      <Text bold>{t('createDroid.title')}</Text>
      <Text color={COLORS.text.muted}>{t('createDroid.identifierTitle')}</Text>
      <Box marginTop={1} />

      <Text>{t('createDroid.identifierPrompt')}</Text>
      <Box marginTop={1} />

      <Box flexDirection="column">
        <Text>{t('createDroid.identifierExamples')}</Text>
        <ChatInput
          placeholder={t('createDroid.identifierPlaceholder')}
          isFocused={isInputting}
          disableSlashCommands
          disableFileSuggestions
          navigation={NO_CHAT_INPUT_NAVIGATION}
          onSubmit={(text) => {
            setIdentifier(text.trim());
            setIsInputting(false);
            setCurrentStep('systemPrompt');
            setIsInputting(true);
          }}
          onEscape={() => {
            setIsInputting(false);
            setCurrentStep('method');
            setIdentifier('');
          }}
          width={60}
        />
      </Box>
    </Box>
  );

  const renderSystemPromptStep = () => (
    <Box flexDirection="column">
      <Text bold>{t('createDroid.title')}</Text>
      <Text color={COLORS.text.muted}>
        {t('createDroid.systemPromptTitle')}
      </Text>
      <Box marginTop={1} />

      <Text>{t('createDroid.systemPromptPrompt')}</Text>
      <Text color={COLORS.text.muted}>{t('createDroid.systemPromptHint')}</Text>
      <Box marginTop={1} />

      <ChatInput
        placeholder={t('createDroid.systemPromptPlaceholder')}
        isFocused={isInputting}
        disableSlashCommands
        disableFileSuggestions
        navigation={NO_CHAT_INPUT_NAVIGATION}
        onSubmit={(text) => {
          setSystemPrompt(text);
          setIsInputting(false);
          setCurrentStep('metaDescription');
          setIsInputting(true);
        }}
        onEscape={() => {
          setIsInputting(false);
          setCurrentStep('identifier');
          setSystemPrompt('');
        }}
        width={80}
      />

      <Box marginTop={1}>
        <Text color={COLORS.text.muted}>{t('createDroid.continueHint')}</Text>
      </Box>
    </Box>
  );

  const renderMetaDescriptionStep = () => (
    <Box flexDirection="column">
      <Text bold>{t('createDroid.title')}</Text>
      <Text color={COLORS.text.muted}>
        {t('createDroid.descriptionOptional')}
      </Text>
      <Box marginTop={1} />

      <Text>{t('createDroid.descriptionPrompt')}</Text>
      <Box marginTop={1} />

      <ChatInput
        placeholder={t('createDroid.descriptionPlaceholder')}
        isFocused={isInputting}
        disableSlashCommands
        disableFileSuggestions
        navigation={NO_CHAT_INPUT_NAVIGATION}
        onSubmit={(text) => {
          setDescription(text.trim());
          setIsInputting(false);
          // The model step anchors on selectedModel, so the selection lands
          // on the same row the old setSelectedIndex(indexOf(...)) picked.
          setCurrentStep('model');
        }}
        onEscape={() => {
          setIsInputting(false);
          setCurrentStep('systemPrompt');
        }}
        width={80}
      />

      <Box marginTop={1}>
        <Text color={COLORS.text.muted}>{t('createDroid.continueHint')}</Text>
      </Box>
    </Box>
  );

  const renderModelStep = () => {
    // The section headers and spacer share the window with the models so the
    // list never renders taller than its fixed slot, however many models exist.
    const rows: ModelStepRow[] = [];
    MODEL_OPTIONS.forEach((model, index) => {
      if (index === 0) {
        rows.push({ kind: 'header', label: t('createDroid.builtInModels') });
      }
      if (index === firstCustomIndex && firstCustomIndex > 0) {
        rows.push({ kind: 'spacer' });
        rows.push({ kind: 'header', label: t('createDroid.customModels') });
      }
      rows.push({ kind: 'model', model, index });
    });
    const selectedRowIndex = rows.findIndex(
      (row) => row.kind === 'model' && row.index === selectedIndex
    );
    const { windowStart, visibleItems, padCount } = getWindowedListSlice({
      items: rows,
      selectedIndex: Math.max(0, selectedRowIndex),
      visibleCount: MODEL_STEP_VISIBLE_ROWS,
      anchorRow: Math.floor(MODEL_STEP_VISIBLE_ROWS / 2),
    });
    const highlightedModel = MODEL_OPTIONS[selectedIndex];
    const descriptionText = highlightedModel
      ? getModelDescription(highlightedModel, t)
      : '';

    return (
      <Box flexDirection="column">
        <Text bold>{t('createDroid.title')}</Text>
        <Text color={COLORS.text.muted}>{t('createDroid.selectModel')}</Text>
        <Box marginTop={1} />

        <Box flexDirection="column" height={MODEL_STEP_VISIBLE_ROWS}>
          {visibleItems.map((row, visibleIdx) => {
            const rowKey = `row-${windowStart + visibleIdx}`;
            if (row.kind === 'spacer') {
              return <Text key={rowKey}> </Text>;
            }
            if (row.kind === 'header') {
              return (
                <Text key={rowKey} color={COLORS.text.muted}>
                  {row.label}
                </Text>
              );
            }
            const isCurrent = row.index === selectedIndex;
            const isChosen = row.model === selectedModel;
            return (
              <Text
                key={rowKey}
                color={isCurrent ? COLORS.primary : COLORS.text.primary}
              >
                {isCurrent ? '> ' : '  '}[{isChosen ? '✓' : ' '}]{' '}
                {getModelDisplayName(row.model, t)}
              </Text>
            );
          })}
          {Array.from({ length: padCount }).map((_, i) => (
            <Text key={`pad-${i}`}> </Text>
          ))}
        </Box>
        {/* Always one row, so moving onto or off a described model keeps the
            pane height steady. */}
        <Text color={COLORS.text.muted}>
          {descriptionText ? `    ${descriptionText}` : ' '}
        </Text>

        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('createDroid.navigationSelectBack')}
          </Text>
        </Box>
      </Box>
    );
  };

  const renderToolsStep = () => {
    const toolCategories = [
      {
        id: 'all',
        label: t('createDroid.allToolsLabel'),
        description: t('createDroid.allToolsDescription'),
      },
      {
        id: 'read-only',
        label: t('createDroid.readOnlyTools'),
        description: t('createDroid.readOnlyDescription'),
      },
      {
        id: 'edit',
        label: t('createDroid.editToolsLabel'),
        description: t('createDroid.editDescription'),
      },
      {
        id: 'execute',
        label: t('createDroid.executeToolsLabel'),
        description: t('createDroid.executeDescription'),
      },
    ];

    // Check if "all" is selected
    const allSelected = selectedCategories.has('all');

    return (
      <Box flexDirection="column">
        <Text bold>{t('createDroid.title')}</Text>
        <Text color={COLORS.text.muted}>
          {t('createDroid.selectToolCategories')}
        </Text>
        <Box marginTop={1} />

        <Box flexDirection="column">
          {toolCategories.map((category, index) => {
            const isCurrent = index === selectedIndex && !showAdvancedTools;
            const isSelected = selectedCategories.has(category.id);
            // Disable other categories if "All tools" is selected
            const isDisabled = category.id !== 'all' && allSelected;

            return (
              <Box key={category.id} flexDirection="column" marginBottom={1}>
                <Text
                  color={
                    isDisabled
                      ? COLORS.text.muted
                      : isCurrent
                        ? COLORS.primary
                        : COLORS.text.primary
                  }
                >
                  {isCurrent ? '> ' : '  '}[{isSelected ? '✓' : ' '}]{' '}
                  {category.label}
                </Text>
                <Text color={COLORS.text.muted}>
                  {'      '}
                  {category.description}
                </Text>
              </Box>
            );
          })}

          <Box marginTop={1} />
          <Text
            color={
              selectedIndex === toolCategories.length && !showAdvancedTools
                ? COLORS.primary
                : COLORS.text.secondary
            }
          >
            {selectedIndex === toolCategories.length && !showAdvancedTools
              ? '> '
              : '  '}
            {t('createDroid.advancedOptions')}
          </Text>
        </Box>

        <Box marginTop={1} flexDirection="column">
          <Text color={COLORS.text.muted}>
            {allSelected
              ? t('createDroid.allToolsSelectedHint')
              : selectedCategories.size === 0
                ? t('createDroid.noCategoriesSelected')
                : t('createDroid.categoriesSelectedCount', {
                    count: selectedCategories.size,
                    label:
                      selectedCategories.size === 1
                        ? t('createDroid.categoryWord_one')
                        : t('createDroid.categoryWord_other'),
                  })}
          </Text>
          <Text color={COLORS.text.muted}>
            {t('createDroid.toolsNavigateHint', {
              action:
                selectedIndex === toolCategories.length
                  ? t('createDroid.openAdvancedAction')
                  : t('createDroid.continueAction'),
            })}
          </Text>
        </Box>
      </Box>
    );
  };

  const renderToolsAdvancedStep = () => {
    const visibleTools = availableTools.slice(
      toolsScrollOffset,
      toolsScrollOffset + visibleToolsCount
    );

    // Find the index where MCP tools start
    const firstMcpIndex = availableTools.findIndex((tool) => tool.isMcp);
    const hasMcpTools = firstMcpIndex !== -1;

    return (
      <Box flexDirection="column">
        <Text bold>{t('createDroid.title')}</Text>
        <Text color={COLORS.text.muted}>
          {t('createDroid.selectIndividualTools')}
        </Text>
        <Box marginTop={1} />

        <Box flexDirection="column">
          {toolsScrollOffset > 0 && (
            <Text color={COLORS.text.muted}>
              {t('createDroid.moreToolsAbove')}
            </Text>
          )}

          {visibleTools.map((tool, index) => {
            const actualIndex = toolsScrollOffset + index;
            const isSelected = selectedTools.has(tool.id);
            const isCurrent = actualIndex === selectedIndex;

            // Show section headers
            const showBuiltInHeader = actualIndex === 0;
            const showMcpHeader = hasMcpTools && actualIndex === firstMcpIndex;

            return (
              <Box key={tool.id} flexDirection="column">
                {showBuiltInHeader && (
                  <Text color={COLORS.text.muted}>
                    {t('createDroid.builtInToolsHeader')}
                  </Text>
                )}
                {showMcpHeader && (
                  <>
                    <Box marginTop={1} />
                    <Text color={COLORS.text.muted}>
                      {t('createDroid.mcpToolsHeader')}
                    </Text>
                  </>
                )}
                <Text color={isCurrent ? COLORS.primary : COLORS.text.primary}>
                  {isCurrent ? '> ' : '  '}[{isSelected ? '✓' : ' '}]{' '}
                  {tool.name}
                  <Text color={COLORS.text.muted}> - {tool.description}</Text>
                </Text>
              </Box>
            );
          })}

          {toolsScrollOffset + visibleToolsCount < availableTools.length && (
            <Text color={COLORS.text.muted}>
              {t('createDroid.moreToolsBelow')}
            </Text>
          )}

          <Box marginTop={1} />
          <Text color={COLORS.text.muted}>
            {t('createDroid.toolsSelectedCount', {
              count: selectedTools.size,
              suffix: selectedTools.size !== 1 ? 's' : '',
            })}
          </Text>
        </Box>

        <Box marginTop={1} flexDirection="column">
          <Text color={COLORS.text.muted}>
            {t('createDroid.advancedToolsHint')}
          </Text>
        </Box>
      </Box>
    );
  };

  const renderReviewStep = () => (
    <Box flexDirection="column">
      <Text bold>{t('createDroid.title')}</Text>
      <Text color={COLORS.text.muted}>{t('createDroid.confirmTitle')}</Text>
      <Box marginTop={1} />

      <Box flexDirection="column">
        <Text>
          {t('createDroid.nameLabel')} {identifier}
        </Text>
        <Text>
          {t('createDroid.locationLabel')}{' '}
          {selectedLocation === 'project'
            ? '.factory/droids/'
            : '~/.factory/droids/'}
        </Text>
        <Text>
          {t('createDroid.toolsLabel')}{' '}
          {useAllTools
            ? t('createDroid.allToolsLabel')
            : selectedCategories.size > 0 && !selectedCategories.has('all')
              ? t('createDroid.categorySummary', {
                  categories: Array.from(selectedCategories).join(', '),
                  count: selectedTools.size,
                })
              : t('createDroid.individualSummary', {
                  count: selectedTools.size,
                })}
        </Text>
        <Text>
          {t('createDroid.modelLabel')} {getModelDisplayName(selectedModel, t)}
        </Text>
        {getModelDescription(selectedModel, t) && (
          <Text color={COLORS.text.muted}>
            {'  '}
            {getModelDescription(selectedModel, t)}
          </Text>
        )}

        {description && (
          <>
            <Box marginTop={1} />
            <Text>{t('createDroid.descriptionLabel')}</Text>
            <Text color={COLORS.text.muted}> {description}</Text>
          </>
        )}

        <Box marginTop={1} />
        <Text>{t('createDroid.systemPromptLabel')}</Text>
        <Text color={COLORS.text.muted}> {systemPrompt.slice(0, 100)}...</Text>
      </Box>

      {error && (
        <Box marginTop={1}>
          <Text color={COLORS.error}>
            {t('createDroid.errorPrefix', { error })}
          </Text>
        </Box>
      )}

      <Box marginTop={1}>
        <Text color={COLORS.text.muted}>{t('createDroid.saveHint')}</Text>
      </Box>
    </Box>
  );

  const contentRef = useMeasuredPaneContent();

  return (
    <Box
      ref={contentRef}
      flexShrink={0}
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={2}
      paddingY={1}
    >
      {currentStep === 'location' && renderLocationStep()}
      {currentStep === 'method' && renderMethodStep()}
      {currentStep === 'describe' && renderDescribeStep()}
      {currentStep === 'generating' && renderGeneratingStep()}
      {currentStep === 'identifier' && renderIdentifierStep()}
      {currentStep === 'systemPrompt' && renderSystemPromptStep()}
      {currentStep === 'metaDescription' && renderMetaDescriptionStep()}
      {currentStep === 'model' && renderModelStep()}
      {currentStep === 'tools' && renderToolsStep()}
      {currentStep === 'toolsAdvanced' && renderToolsAdvancedStep()}
      {currentStep === 'review' && renderReviewStep()}
    </Box>
  );
}
