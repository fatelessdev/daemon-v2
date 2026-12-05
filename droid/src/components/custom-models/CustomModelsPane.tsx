import { Box, Text } from 'ink';
import { useContext, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import {
  CUSTOM_MODEL_DEFAULT_OPTION,
  CustomModelAuthentication,
  CustomModelEditorGroup,
  CustomModelEditorMode,
} from '@factory/common/settings';
import { getModelConfig, parseBuiltInModelID } from '@factory/utils/llm';
import {
  canUseCustomModelForm,
  detectCustomModelBaseModelId,
  getCustomModelEditorFields,
  getCustomModelEditorSecrets,
  getWrappedCustomModel,
  parseCustomModelObject,
} from '@factory/utils/settings';

import { COLORS } from '@/components/chat/themedColors';
import { MenuListRegion } from '@/components/common/enums';
import { FilterableMenuContainer } from '@/components/common/FilterableMenuContainer';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import {
  getMenuContentWidth,
  MenuContainer,
} from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { ScrollableDetailView } from '@/components/common/ScrollableDetailView';
import { TextInput } from '@/components/common/TextInput';
import { CustomModelsContext } from '@/components/custom-models/CustomModelsContext';
import type { CustomModelsManager } from '@/components/custom-models/CustomModelsManager';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { wrapTerminalText } from '@/utils/terminalSegments';

import type { CustomModelEditorField } from '@factory/common/settings';

interface ModelRow {
  id: string;
  label: string;
  select: () => void;
}

function safe(text: string): string {
  return sanitizeTerminalDisplayText(text, { stripSgr: true }).replace(
    /[\r\n\t]/g,
    ' '
  );
}

/** Ink renderer for the same semantic fields and actions used by the app modal. */
export function CustomModelsEditor({
  manager,
  height,
  onClose,
  machine,
}: {
  manager: CustomModelsManager;
  height: number;
  onClose: () => void;
  /** Names the droid's machine whose custom models these are. */
  machine?: string;
}) {
  const { t } = useTranslation();
  const title = machine
    ? t('common:customModels.titleRemote', { machine: safe(machine) })
    : t('common:customModels.title');
  const { width } = useTerminalDimensions();
  const snapshot = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const [query, setQuery] = useState('');
  const { draft, view, busy, awaitingEditor, error } = snapshot;
  const state = draft?.editor;
  const fields = state ? getCustomModelEditorFields(state) : [];
  const detectedBaseModelId = state
    ? detectCustomModelBaseModelId(parseCustomModelObject(state.json)?.model)
    : undefined;
  const field =
    typeof view === 'object'
      ? fields.find((item) => item.id === view.field)
      : undefined;
  const editingText =
    field && field.control !== 'choice' && field.control !== 'key-value';
  const isList = view === 'list';
  const label = (item: CustomModelEditorField) => {
    const name =
      item.id === 'apiKey' &&
      state?.authentication === CustomModelAuthentication.Environment
        ? 'environment'
        : item.id === 'bedrock.awsCredentialExport' &&
            item.label.endsWith('(optional)')
          ? 'bedrock.awsCredentialExportOptional'
          : item.id;
    return t(`common:customModels.fields.${name}`, {
      defaultValue: item.label,
    });
  };
  const optionLabel = (
    option: { value: string; label: string },
    item: CustomModelEditorField
  ) => {
    if (item.id === 'baseModelId') {
      if (option.value !== CUSTOM_MODEL_DEFAULT_OPTION) {
        // Built-in model names are product names, and their IDs contain
        // dots that i18next would read as nested keys.
        return option.label;
      }
      return detectedBaseModelId
        ? t('common:customModels.options.baseModelAuto', {
            model:
              item.options.find(
                (candidate) => candidate.value === detectedBaseModelId
              )?.label ?? getModelConfig(detectedBaseModelId).displayName,
          })
        : t('common:customModels.options.baseModelAutoNoMatch');
    }
    const group =
      item.id === 'reasoningEffort'
        ? 'reasoningEffort.'
        : item.id === 'bedrock.authMethod'
          ? 'bedrockAuth.'
          : item.id === 'azure.authMethod'
            ? 'azureAuth.'
            : '';
    return t(`common:customModels.options.${group}${option.value}`, {
      defaultValue: option.label,
    });
  };
  const fieldValue = (item: CustomModelEditorField): string => {
    switch (item.control) {
      case 'secret':
        return item.value
          ? t('common:customModels.hidden')
          : t('common:customModels.empty');
      case 'choice': {
        const option = item.options.find(
          (candidate) => candidate.value === item.value
        );
        return option
          ? optionLabel(option, item)
          : t('common:customModels.empty');
      }
      case 'text':
      case 'number':
      case 'json-object':
        return safe(item.value) || t('common:customModels.default');
      case 'key-value':
        return t('common:customModels.editJson');
      default: {
        const unreachable: never = item.control;
        return unreachable;
      }
    }
  };
  const back = () => {
    if (busy) return;
    if (awaitingEditor) {
      void manager.finishEditor(false);
      return;
    }
    if (typeof view === 'object') manager.navigate(view.parent);
    else if (view === 'list') onClose();
    else if (view === 'delete')
      manager.navigate(
        state?.mode === CustomModelEditorMode.Json ? 'json' : 'form'
      );
    else if (view === 'advanced' || view === 'authentication-options')
      manager.navigate('form');
    else manager.cancelDraft();
  };
  const goJson = () => {
    manager.dispatch({ type: 'mode', value: CustomModelEditorMode.Json });
    manager.navigate('json');
  };
  const rows: ModelRow[] = [];
  if (awaitingEditor) {
    rows.push(
      {
        id: 'apply-editor',
        label: t('common:customModels.applyEditor'),
        select: () => {
          void manager.finishEditor(true);
        },
      },
      {
        id: 'cancel-editor',
        label: t('common:customModels.cancel'),
        select: () => {
          void manager.finishEditor(false);
        },
      }
    );
  } else if (isList) {
    rows.push({
      id: 'add',
      label: t('common:customModels.add'),
      select: () => manager.start(),
    });
    for (const model of snapshot.list?.models ?? []) {
      const name = safe(model.displayName || model.model);
      if (!name.toLowerCase().includes(query.toLowerCase())) continue;
      rows.push({
        id: `model-${model.rawIndex}`,
        label: `${name}${model.isValid ? '' : ` (${t('common:customModels.invalid')})`}`,
        select: () => manager.start(model),
      });
    }
    rows.push({
      id: 'refresh',
      label: t('common:customModels.refresh'),
      select: () => {
        void manager.reload();
      },
    });
  } else if (field && typeof view === 'object') {
    for (const option of field.options) {
      rows.push({
        id: option.value,
        label: optionLabel(option, field),
        select: () => {
          manager.dispatch({
            type: 'field',
            field: field.id,
            value: option.value,
          });
          manager.navigate(view.parent);
        },
      });
    }
  } else if (view === 'delete') {
    rows.push(
      {
        id: 'cancel',
        label: t('common:customModels.cancel'),
        select: () =>
          manager.navigate(
            state?.mode === CustomModelEditorMode.Json ? 'json' : 'form'
          ),
      },
      {
        id: 'delete',
        label: t('common:customModels.confirmDelete'),
        select: () => {
          void manager.save(true);
        },
      }
    );
  } else if (view === 'json' && state) {
    rows.push(
      {
        id: 'edit-json',
        label: t('common:customModels.editJson'),
        select: () => {
          void manager.editJson();
        },
      },
      {
        id: 'format',
        label: t('common:customModels.format'),
        select: () => manager.dispatch({ type: 'format' }),
      }
    );
    if (getWrappedCustomModel(state.json))
      rows.push({
        id: 'unwrap',
        label: t('common:customModels.unwrap'),
        select: () => manager.dispatch({ type: 'unwrap' }),
      });
    if (canUseCustomModelForm(parseCustomModelObject(state.json)))
      rows.push({
        id: 'form',
        label: t('common:customModels.form'),
        select: () => {
          manager.dispatch({ type: 'mode', value: CustomModelEditorMode.Form });
          manager.navigate('form');
        },
      });
  } else if (
    view === 'form' ||
    view === 'advanced' ||
    view === 'authentication-options'
  ) {
    const groups =
      view === 'advanced'
        ? [CustomModelEditorGroup.Advanced]
        : view === 'authentication-options'
          ? [CustomModelEditorGroup.AuthenticationOptions]
          : [
              CustomModelEditorGroup.Model,
              CustomModelEditorGroup.Authentication,
              CustomModelEditorGroup.Display,
            ];
    for (const group of groups) {
      for (const item of fields.filter(
        (candidate) => candidate.group === group
      )) {
        rows.push({
          id: item.id,
          label: `${label(item)}: ${fieldValue(item)}`,
          select: () =>
            item.control === 'key-value'
              ? goJson()
              : manager.navigate({ field: item.id, parent: view }),
        });
      }
    }
    if (view === 'form') {
      if (
        fields.some(
          (item) => item.group === CustomModelEditorGroup.AuthenticationOptions
        )
      )
        rows.push({
          id: 'auth-options',
          label: t('common:customModels.authenticationOptions'),
          select: () => manager.navigate('authentication-options'),
        });
      rows.push(
        {
          id: 'advanced',
          label: t('common:customModels.advanced'),
          select: () => manager.navigate('advanced'),
        },
        { id: 'json', label: t('common:customModels.editJson'), select: goJson }
      );
    } else
      rows.push({
        id: 'back',
        label: t('common:customModels.back'),
        select: () => manager.navigate('form'),
      });
  }
  if (state && (view === 'form' || view === 'json') && !awaitingEditor) {
    for (const path of getCustomModelEditorSecrets(state)) {
      rows.push({
        id: `remove-${JSON.stringify(path)}`,
        label: t('common:customModels.removeStored', {
          field: safe(path.join('.')),
        }),
        select: () => manager.dispatch({ type: 'remove-secret', path }),
      });
    }
    rows.push({
      id: 'save',
      label: t('common:customModels.save'),
      select: () => {
        void manager.save();
      },
    });
    if (draft?.original)
      rows.push({
        id: 'delete',
        label: t('common:customModels.delete'),
        select: () => manager.navigate('delete'),
      });
    rows.push({
      id: 'cancel',
      label: t('common:customModels.discard'),
      select: () => manager.cancelDraft(),
    });
  }
  const { selectedIndex, focusedRegion } = useMenuListSelection({
    rows,
    rowKey: (row) => row.id,
    anchorKey: field?.value ?? rows[0]?.id ?? null,
    epoch:
      typeof view === 'object'
        ? view.field
        : awaitingEditor
          ? 'awaiting-editor'
          : view,
    hasSearchRegion: isList,
    enableCharKeys: !isList,
    isActive: !busy && !editingText,
    onSelect: (row) => row.select(),
    onCancel: back,
  });
  useKeypressHandler(
    (event) => {
      if (isKey(event, NamedKey.Escape)) back();
    },
    { isActive: !!editingText && !busy }
  );
  const hint = busy
    ? t('common:customModels.working')
    : awaitingEditor
      ? t('common:customModels.editorPending')
      : field?.helper
        ? t(
            `common:customModels.hints.${
              field.id === 'baseModelId' &&
              !(parseBuiltInModelID(field.value) ?? detectedBaseModelId)
                ? 'baseModelIdNoMatch'
                : field.id
            }`,
            { defaultValue: field.helper }
          )
        : view === 'json'
          ? t('common:customModels.jsonHint')
          : t('common:customModels.personalHint');
  const contentWidth = getMenuContentWidth(width);
  const detailLines = [
    ...wrapTerminalText(safe(hint), contentWidth, 3).map((text) => ({
      text,
      color: COLORS.text.muted,
    })),
    ...(error
      ? wrapTerminalText(safe(error), contentWidth, 4).map((text) => ({
          text,
          color: COLORS.error,
        }))
      : []),
  ];
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight: height,
    chromeRows: (isList ? 8 : 6) + detailLines.length,
    fallbackRows: 12,
  });
  const { visibleItems, windowStart } = getWindowedListSlice({
    items: rows,
    selectedIndex,
    visibleCount,
  });
  const content = (
    <Box flexDirection="column">
      {editingText && field && typeof view === 'object' ? (
        <>
          <Text wrap="truncate">{label(field)}</Text>
          <TextInput
            key={field.id}
            value={sanitizeTerminalDisplayText(field.value, { stripSgr: true })}
            mask={field.control === 'secret' ? '*' : undefined}
            focus={!busy}
            maxVisibleRows={Math.max(1, visibleCount - 1)}
            width={contentWidth}
            onChange={(value) =>
              manager.dispatch({ type: 'field', field: field.id, value })
            }
            onSubmit={() => manager.navigate(view.parent)}
          />
        </>
      ) : (
        visibleItems.map((row, index) => (
          <Text
            key={row.id}
            wrap="truncate"
            color={
              windowStart + index === selectedIndex ? COLORS.primary : undefined
            }
          >
            {windowStart + index === selectedIndex ? '> ' : '  '}
            {safe(row.label)}
          </Text>
        ))
      )}
      <ScrollableDetailView
        lines={detailLines}
        viewportHeight={detailLines.length}
        isActive={false}
        wrap="truncate"
      />
    </Box>
  );
  return isList ? (
    <FilterableMenuContainer
      title={title}
      helpText={t('common:customModels.navigation')}
      searchValue={query}
      onSearchChange={setQuery}
      searchPlaceholder={t('common:customModels.search')}
      searchFocused={!busy && focusedRegion === MenuListRegion.Search}
    >
      {content}
    </FilterableMenuContainer>
  ) : (
    <MenuContainer
      title={view === 'delete' ? t('common:customModels.confirmDelete') : title}
      helpText={t(
        editingText
          ? 'common:customModels.inputNavigation'
          : 'common:customModels.navigation'
      )}
      showDefaultHelp={false}
    >
      {content}
    </MenuContainer>
  );
}

export function CustomModelsPane({
  height,
  onClose,
}: PaneComponentProps<PaneKind.CustomModels>) {
  const wiring = useContext(CustomModelsContext);
  return wiring ? (
    <CustomModelsEditor
      manager={wiring.manager}
      height={height}
      onClose={onClose}
      machine={wiring.machine}
    />
  ) : (
    <Box />
  );
}
