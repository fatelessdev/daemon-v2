import * as fs from 'fs/promises';

import { Box, Text } from 'ink';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { getDefaultSpecSaveDir } from '@factory/runtime/spec-paths';

import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import {
  PROJECT_SPEC_SAVE_DIR,
  USER_HOME_SPEC_SAVE_DIR,
} from '@/services/constants';
import { resolveSpecSaveDirectory } from '@/utils/factoryPaths';

interface SpecSaveDirSelectorProps {
  projectFactoryDetected: boolean;
  gitRootDir: string | null;
  /** The saved setting; undefined when none is set and specs go to the default. */
  initialValue: string | undefined;
  /** Where specs go while the setting is unset, as the Default row shows it. */
  defaultDir?: string;
  onCancel: () => void;
  /** Called with undefined to unset the setting so specs go to the default. */
  onSave: (value: string | undefined) => void;
  title?: string;
  /**
   * Create a custom directory on this machine before saving it. Off for
   * another machine's setting: that machine's daemon validates the path.
   */
  createCustomDirectory?: boolean;
}

interface DirOption {
  value: string;
  label: string;
  disabled: boolean;
}

function dirOptionRowKey(option: DirOption): string {
  return option.value;
}

export function SpecSaveDirSelector({
  projectFactoryDetected,
  gitRootDir,
  initialValue,
  defaultDir = getDefaultSpecSaveDir(),
  onCancel,
  onSave,
  title,
  createCustomDirectory = true,
}: SpecSaveDirSelectorProps) {
  const { t } = useTranslation();
  const [showCustomInput, setShowCustomInput] = useState(false);
  const [customInput, setCustomInput] = useState(initialValue ?? '');
  const [error, setError] = useState<string | null>(null);

  const projectLabel = projectFactoryDetected
    ? t('common:specSaveDir.projectRoot')
    : gitRootDir
      ? t('common:specSaveDir.noFactoryInGit')
      : t('common:specSaveDir.noFactory');

  const presetOptions: DirOption[] = [
    {
      value: PROJECT_SPEC_SAVE_DIR,
      label: projectLabel,
      disabled: !projectFactoryDetected,
    },
    {
      value: USER_HOME_SPEC_SAVE_DIR,
      label: t('common:specSaveDir.userHome'),
      disabled: false,
    },
    { value: 'custom', label: t('common:specSaveDir.custom'), disabled: false },
  ];
  // The default folder, which no preset names; picking it unsets the setting.
  const options: DirOption[] = [
    {
      value: 'default',
      label: t('common:specSaveDir.default', { path: defaultDir }),
      disabled: false,
    },
    ...presetOptions,
  ];

  // Custom paths anchor on User Home.
  const anchorKey =
    initialValue === undefined
      ? 'default'
      : initialValue === PROJECT_SPEC_SAVE_DIR && projectFactoryDetected
        ? PROJECT_SPEC_SAVE_DIR
        : USER_HOME_SPEC_SAVE_DIR;

  const { selectedIndex } = useMenuListSelection({
    rows: options,
    isSelectable: (option) => !option.disabled,
    rowKey: dirOptionRowKey,
    anchorKey,
    onSelect: (option) => {
      if (option.value === 'default') {
        if (initialValue === undefined) onCancel();
        else onSave(undefined);
      } else if (option.value === 'custom') {
        setShowCustomInput(true);
      } else {
        onSave(option.value);
      }
    },
    onCancel: showCustomInput
      ? () => {
          setShowCustomInput(false);
          setError(null);
        }
      : onCancel,
    isActive: !showCustomInput,
  });

  // Custom input handling
  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (!showCustomInput) return;

      if (isKey(event, NamedKey.Escape)) {
        setShowCustomInput(false);
        setError(null);
        return;
      }

      if (isKey(event, NamedKey.Return)) {
        void (async () => {
          const entered = customInput.trim();
          if (!entered) {
            setError(t('common:specSaveDir.errorEmpty'));
            return;
          }
          if (!createCustomDirectory) {
            onSave(entered);
            return;
          }
          const resolved = resolveSpecSaveDirectory(entered);
          try {
            await fs.mkdir(resolved, { recursive: true });
            onSave(entered);
          } catch {
            setError(t('common:specSaveDir.errorInvalid'));
          }
        })();
        return;
      }

      if (
        isKey(event, NamedKey.Backspace) ||
        isKey(event, NamedKey.Delete) ||
        char === '\x08' ||
        char === '\x7f'
      ) {
        setCustomInput((prev) => (prev.length > 0 ? prev.slice(0, -1) : prev));
        return;
      }

      if (char) {
        setCustomInput((prev) => prev + char);
      }
    },
    { isActive: showCustomInput }
  );

  return (
    <MenuContainer title={title ?? t('common:specSaveDir.title')}>
      {options.map((option, idx) => {
        const isSelected = idx === selectedIndex;
        const isDisabled = option.disabled;

        return (
          <Text
            key={option.value}
            color={
              isDisabled
                ? COLORS.text.muted
                : isSelected
                  ? COLORS.primary
                  : undefined
            }
          >
            {isSelected ? '> ' : '  '}
            {option.label}
          </Text>
        );
      })}
      {showCustomInput && (
        <>
          <Box marginTop={1} />
          <Text>
            {t('common:specSaveDir.enterCustomPath')}
            {customInput || ''}
          </Text>
          {error && (
            <Text color={COLORS.error}>
              {t('common:specSaveDir.errorPrefix', { error })}
            </Text>
          )}
        </>
      )}
    </MenuContainer>
  );
}

// no default export to satisfy import/no-default-export
