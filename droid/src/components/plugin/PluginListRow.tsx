import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { PLUGIN_CONTENT_HEIGHT } from '@/components/plugin/constants';
import { toSingleLinePluginText } from '@/components/plugin/pluginDisplay';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';

import type { ReactNode } from 'react';

function PluginInfoRow({ label, value }: { label: string; value: string }) {
  return (
    <Text>
      <Text color={COLORS.text.muted}>{label}</Text>
      {value}
    </Text>
  );
}

interface PluginInfoField {
  label: string;
  value: string;
  /** Muted note rendered on its own line directly under the field. */
  note?: string;
}

/**
 * Shared Info page for a plugin, used by both the Available and Installed
 * action flows so the two surfaces render identically; they differ only in
 * which fields they can know.
 */
export function PluginInfoPage({
  title,
  helpText,
  fields,
  description,
  children,
}: {
  title: string;
  helpText: string;
  fields: Array<PluginInfoField | false | undefined>;
  description?: string;
  children?: ReactNode;
}) {
  return (
    <MenuContainer
      title={title}
      helpText={helpText}
      minContentHeight={PLUGIN_CONTENT_HEIGHT}
    >
      <Box flexDirection="column">
        {fields
          .filter((field): field is PluginInfoField => Boolean(field))
          .map((field) => (
            <Box key={field.label} flexDirection="column">
              <PluginInfoRow label={field.label} value={field.value} />
              {field.note && (
                <Text color={COLORS.text.muted}>{field.note}</Text>
              )}
            </Box>
          ))}
        {description && (
          <Box marginTop={1}>
            <Text color={COLORS.text.muted}>{description}</Text>
          </Box>
        )}
        {children}
      </Box>
    </MenuContainer>
  );
}

/** Dismisses a page on Enter, Escape, or q while it is active. */
export function useDismissKeys(onDismiss: () => void, isActive: boolean) {
  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (
        isKey(event, NamedKey.Return) ||
        isKey(event, NamedKey.Escape) ||
        char?.toLowerCase() === 'q'
      ) {
        onDismiss();
        return true;
      }
      return false;
    },
    { isActive, layer: KeypressLayer.Navigation }
  );
}

/**
 * Shared actions-menu page: a titled list of options with the standard `>`
 * selection cursor. Extra context (meta rows) renders above the options.
 */
export function PluginActionMenuPage({
  title,
  labels,
  selectedIndex,
  helpText,
  children,
}: {
  title: string;
  labels: string[];
  selectedIndex: number;
  helpText?: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <MenuContainer
      title={title}
      helpText={helpText ?? t('common:plugins.helpNavigateSelect')}
      minContentHeight={PLUGIN_CONTENT_HEIGHT}
    >
      <Box flexDirection="column">
        {children}
        {labels.map((label, index) => {
          const isSelected = index === selectedIndex;
          return (
            <Text
              key={label}
              color={isSelected ? COLORS.primary : COLORS.text.primary}
            >
              {isSelected ? '> ' : '  '}
              {label}
            </Text>
          );
        })}
      </Box>
    </MenuContainer>
  );
}

/** Shared in-progress page shown while a plugin or marketplace op runs. */
export function PluginProgressPage({
  title,
  text,
}: {
  title: string;
  text: string;
}) {
  return (
    <MenuContainer title={title} minContentHeight={PLUGIN_CONTENT_HEIGHT}>
      <Text color={COLORS.text.muted}>{text}</Text>
    </MenuContainer>
  );
}

/** Shared sticky result page; pair with useDismissKeys to leave it. */
export function PluginResultPage({
  title,
  success,
  successText,
  errorText,
}: {
  title: string;
  success: boolean;
  successText: string;
  errorText: string;
}) {
  const { t } = useTranslation();
  return (
    <MenuContainer
      title={title}
      helpText={t('common:plugins.helpContinue')}
      minContentHeight={PLUGIN_CONTENT_HEIGHT}
    >
      {success ? (
        <Text color={COLORS.success}>{successText}</Text>
      ) : (
        <Text color={COLORS.error}>{errorText}</Text>
      )}
    </MenuContainer>
  );
}

interface PluginListRowProps {
  badge?: string;
  description?: string;
  dimmed?: boolean;
  isSelected: boolean;
  marketplace?: string;
  name: string;
  status?: string;
  warning?: string;
}

export function PluginListRow({
  badge,
  description,
  dimmed,
  isSelected,
  marketplace,
  name,
  status,
  warning,
}: PluginListRowProps) {
  const nameColor = isSelected
    ? COLORS.primary
    : dimmed
      ? COLORS.text.muted
      : COLORS.text.primary;

  const suffixParts: string[] = [];
  if (marketplace) suffixParts.push(`@${toSingleLinePluginText(marketplace)}`);
  if (badge) suffixParts.push(`[${toSingleLinePluginText(badge)}]`);
  // Status precedes the description so truncate-end trims prose, not state.
  if (status) suffixParts.push(toSingleLinePluginText(status));
  if (description) suffixParts.push(toSingleLinePluginText(description));
  const suffix = suffixParts.length > 0 ? `  ${suffixParts.join(' · ')}` : '';

  return (
    <Text color={warning ? COLORS.warning : nameColor} wrap="truncate-end">
      {isSelected ? '> ' : '  '}
      {warning ? '! ' : ''}
      <Text bold={isSelected} color={nameColor}>
        {toSingleLinePluginText(name)}
      </Text>
      <Text color={COLORS.text.muted}>{suffix}</Text>
      {warning ? (
        <Text color={COLORS.warning}>
          {`  ${toSingleLinePluginText(warning)}`}
        </Text>
      ) : null}
    </Text>
  );
}
