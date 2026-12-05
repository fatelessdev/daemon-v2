import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import { getWindowedListSlice } from '@/components/common/getWindowedListSlice';
import {
  getMenuContentWidth,
  MenuContainer,
} from '@/components/common/MenuContainer';
import { StyledHelpText } from '@/components/common/StyledHelpText';
import {
  MENU_STEP_FRAME_ROWS,
  PLUGIN_CONTENT_HEIGHT,
} from '@/components/plugin/constants';
import { toSingleLinePluginText } from '@/components/plugin/pluginDisplay';
import type { MenuStepLayout, MenuStepRows } from '@/components/plugin/types';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import { truncateEndByDisplayWidth } from '@/utils/displayWidth';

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
  minContentHeight = PLUGIN_CONTENT_HEIGHT,
  visibleCount = labels.length,
  frameless = false,
  showHelp = true,
  children,
}: {
  title: string;
  labels: string[];
  selectedIndex: number;
  helpText?: string;
  minContentHeight?: number;
  /** Drop the frame, title, and help row so a short pane keeps its content. */
  frameless?: boolean;
  /** False when an enclosing pane footer already names the same keys. */
  showHelp?: boolean;
  /** Option rows to show; the window follows the selection. */
  visibleCount?: number;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const { windowStart, visibleItems } = getWindowedListSlice({
    items: labels,
    selectedIndex,
    visibleCount,
  });
  const content = (
    <Box flexDirection="column">
      {children}
      {visibleItems.map((label, index) => {
        const isSelected = windowStart + index === selectedIndex;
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
  );
  if (frameless) return content;
  return (
    <MenuContainer
      title={title}
      helpText={
        showHelp
          ? (helpText ?? t('common:plugins.helpNavigateSelect'))
          : undefined
      }
      showDefaultHelp={showHelp}
      minContentHeight={minContentHeight}
    >
      {content}
    </MenuContainer>
  );
}

/**
 * Splits the content rows a pane leaves between the menu rows. One action row
 * always shows, then rows go to the first error row, the remaining actions
 * (the list scrolls through any left out), Source, Scope, and the spacer above
 * the actions, in that order; whatever remains extends the error.
 */
function allocateMenuStepRows(
  contentRows: number | undefined,
  actionCount: number,
  hasError: boolean
): MenuStepRows {
  if (contentRows === undefined) {
    return {
      actionRows: undefined,
      errorRows: undefined,
      showSource: true,
      showScope: true,
      showSpacer: true,
    };
  }
  let remaining = contentRows - 1;
  const take = () => {
    if (remaining < 1) return false;
    remaining -= 1;
    return true;
  };
  const showError = hasError && take();
  let actionRows = 1;
  while (actionRows < actionCount && take()) actionRows += 1;
  const showSource = take();
  const showScope = take();
  const showSpacer = take();
  return {
    actionRows,
    errorRows: showError ? 1 + remaining : 0,
    showSource,
    showScope,
    showSpacer,
  };
}

/**
 * Lays out a marketplace action menu in the `bodyRows` its enclosing pane
 * leaves it. Too few rows for every part must not push the actions past them:
 * Yoga squeezes the overflow into the frame and the last action lands on the
 * bottom border.
 */
function getMenuStepLayout({
  bodyRows,
  terminalWidth,
  actionCount,
  hasError,
}: {
  bodyRows: number | undefined;
  terminalWidth: number;
  actionCount: number;
  hasError: boolean;
}): MenuStepLayout {
  const frameRows =
    bodyRows === undefined ? undefined : bodyRows - MENU_STEP_FRAME_ROWS;
  const errorRowCount = hasError ? 1 : 0;
  // When the actions and one error row do not fit, the title moves into the
  // content: that frees its header row and the blank row under it for one
  // row of cost.
  const inlineTitle =
    frameRows !== undefined && frameRows < actionCount + errorRowCount;
  // When the framed content cannot hold the title, one action, and the error
  // row, the frame goes and its rows join the content; Yoga would otherwise
  // collapse the title onto the selected action. The title then shows only
  // once those rows remain.
  const frameless = inlineTitle && frameRows < 1 + errorRowCount;
  const framelessRows = frameless
    ? frameRows + MENU_STEP_FRAME_ROWS
    : undefined;
  const showInlineTitle =
    inlineTitle &&
    (framelessRows === undefined || framelessRows >= 2 + errorRowCount);
  const contentRows =
    framelessRows !== undefined
      ? framelessRows - (showInlineTitle ? 1 : 0)
      : frameRows === undefined
        ? undefined
        : frameRows + (inlineTitle ? 1 : 0);
  const paneContentWidth = getMenuContentWidth(terminalWidth);
  return {
    ...allocateMenuStepRows(contentRows, actionCount, hasError),
    inlineTitle,
    showInlineTitle,
    frameless,
    contentRows,
    contentWidth: frameless
      ? paneContentWidth
      : getMenuContentWidth(paneContentWidth),
    minContentHeight:
      frameRows === undefined
        ? undefined
        : Math.max(
            0,
            Math.min(
              PLUGIN_CONTENT_HEIGHT,
              inlineTitle ? frameRows + 2 : frameRows
            )
          ),
  };
}

/**
 * Wraps `prefix + text` to `width` and keeps at most `maxRows` rows, ending
 * the last kept row with an ellipsis. Returns the text part with explicit row
 * breaks so Ink cannot rewrap it past the budget.
 */
export function fitTextToRows({
  prefix,
  text,
  width,
  maxRows,
}: {
  prefix: string;
  text: string;
  width: number;
  maxRows: number;
}): string {
  const rows = wrapTextToPhysicalRows(`${prefix}${text}`, width);
  if (rows.length <= maxRows || !rows[0]?.startsWith(prefix)) {
    return text;
  }
  // Ink drops the space a soft wrap breaks at; match it on the rows kept here.
  const kept = rows
    .slice(0, maxRows)
    .map((row, index) => (index === 0 ? row : row.trimStart()));
  kept[kept.length - 1] = truncateEndByDisplayWidth(
    `${kept[kept.length - 1]}…`,
    width
  );
  return kept.join('\n').slice(prefix.length);
}

/**
 * A marketplace's action menu: its title, Source, Scope, an optional error,
 * then the actions, each in the rows getMenuStepLayout gives it.
 */
export function MarketplaceMenuStepPage({
  title,
  source,
  scope,
  errorText,
  labels,
  selectedIndex,
  bodyRows,
}: {
  title: string;
  source: string;
  scope: string;
  errorText?: string;
  labels: string[];
  selectedIndex: number;
  /** Rows the enclosing pane leaves; undefined outside one. */
  bodyRows: number | undefined;
}) {
  const { t } = useTranslation();
  const { width: terminalWidth } = useTerminalDimensions();
  const {
    inlineTitle,
    showInlineTitle,
    frameless,
    contentWidth,
    minContentHeight,
    actionRows,
    errorRows,
    showSource,
    showScope,
    showSpacer,
  } = getMenuStepLayout({
    bodyRows,
    terminalWidth,
    actionCount: labels.length,
    hasError: Boolean(errorText),
  });
  // The header title would wrap a long name onto extra rows that the layout
  // does not count.
  const shownTitle = truncateEndByDisplayWidth(title, contentWidth);
  const errorLabel = t('common:plugins.marketplaceErrorLabel');
  return (
    <PluginActionMenuPage
      title={inlineTitle ? '' : shownTitle}
      labels={labels}
      selectedIndex={selectedIndex}
      visibleCount={actionRows}
      frameless={frameless}
      showHelp={false}
      minContentHeight={minContentHeight}
    >
      <Box marginBottom={showSpacer ? 1 : 0} flexDirection="column">
        {showInlineTitle && (
          <Text bold color={COLORS.text.menuTitle} wrap="truncate-end">
            {shownTitle}
          </Text>
        )}
        {showSource && (
          <Text wrap="truncate-end">
            <Text color={COLORS.text.muted}>
              {t('common:plugins.marketplaceSourceLabel')}
            </Text>
            {source}
          </Text>
        )}
        {showScope && (
          <Text wrap="truncate-end">
            <Text color={COLORS.text.muted}>
              {t('common:plugins.marketplaceScopeLabel')}
            </Text>
            {scope}
          </Text>
        )}
        {errorText && errorRows !== 0 && (
          <Text>
            <Text color={COLORS.text.muted}>{errorLabel}</Text>
            <Text color={COLORS.error}>
              {errorRows === undefined
                ? errorText
                : fitTextToRows({
                    prefix: errorLabel,
                    text: errorText,
                    width: contentWidth,
                    maxRows: errorRows,
                  })}
            </Text>
          </Text>
        )}
      </Box>
    </PluginActionMenuPage>
  );
}

export function getPluginTabTextRows(
  text: string,
  terminalWidth: number
): number {
  return wrapTextToPhysicalRows(text, getMenuContentWidth(terminalWidth))
    .length;
}

/**
 * A tab body's message, with an optional hint under a gap row, inside the
 * `rows` the tab leaves. The message keeps every row there is, ending in an
 * ellipsis, and the hint shows only when it fits whole; with no rows left it
 * draws nothing. Yoga would otherwise draw the overflow over the frame's
 * bottom border.
 */
export function PluginTabMessage({
  message,
  hint,
  color = COLORS.text.muted,
  rows,
}: {
  message: string;
  hint?: string;
  color?: string;
  /** Undefined outside a pane, where nothing is cut. */
  rows: number | undefined;
}) {
  const { width: terminalWidth } = useTerminalDimensions();
  if (rows !== undefined && rows <= 0) return null;
  const hintRows =
    hint === undefined ? 0 : 1 + getPluginTabTextRows(hint, terminalWidth);
  const showHint =
    hint !== undefined &&
    (rows === undefined ||
      rows - hintRows >= getPluginTabTextRows(message, terminalWidth));
  const shownMessage =
    rows === undefined
      ? message
      : fitTextToRows({
          prefix: '',
          text: message,
          width: getMenuContentWidth(terminalWidth),
          maxRows: rows - (showHint ? hintRows : 0),
        });
  return (
    <Box flexDirection="column">
      <Text color={color}>{shownMessage}</Text>
      {showHint && (
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>{hint}</Text>
        </Box>
      )}
    </Box>
  );
}

/**
 * Status body shared by the progress and result pages. Inside a pane it takes
 * the menu step layout with the status text as the error and
 * the help line as the one action row, so a short pane cannot push the text
 * onto the frame border or the help line past the pane.
 */
function PluginStatusPage({
  title,
  text,
  color,
  helpText,
  bodyRows,
}: {
  title: string;
  text: string;
  color: string;
  helpText?: string;
  bodyRows: number | undefined;
}) {
  const { width: terminalWidth } = useTerminalDimensions();
  const {
    showInlineTitle,
    frameless,
    contentRows,
    contentWidth,
    minContentHeight,
  } = getMenuStepLayout({
    bodyRows,
    terminalWidth,
    actionCount: 1,
    hasError: true,
  });
  // The text outranks the help line when only one row is left.
  const showHelp =
    helpText !== undefined && (contentRows === undefined || contentRows > 1);
  const textRows =
    contentRows === undefined
      ? undefined
      : Math.max(1, contentRows - (showHelp ? 1 : 0));
  const shownText =
    textRows === undefined
      ? text
      : fitTextToRows({
          prefix: '',
          text,
          width: contentWidth,
          maxRows: textRows,
        });
  const shownTitle =
    contentRows === undefined
      ? title
      : truncateEndByDisplayWidth(title, contentWidth);
  if (frameless) {
    return (
      <Box flexDirection="column">
        {showInlineTitle && (
          <Text bold color={COLORS.text.menuTitle} wrap="truncate-end">
            {shownTitle}
          </Text>
        )}
        <Text color={color}>{shownText}</Text>
        {showHelp && (
          <StyledHelpText
            text={truncateEndByDisplayWidth(helpText, contentWidth)}
          />
        )}
      </Box>
    );
  }
  return (
    <MenuContainer
      title={shownTitle}
      helpText={showHelp ? helpText : undefined}
      showDefaultHelp={contentRows === undefined}
      minContentHeight={
        minContentHeight === undefined || textRows === undefined
          ? PLUGIN_CONTENT_HEIGHT
          : Math.min(minContentHeight, textRows)
      }
    >
      <Text color={color}>{shownText}</Text>
    </MenuContainer>
  );
}

/** Shared in-progress page shown while a plugin or marketplace op runs. */
export function PluginProgressPage({
  title,
  text,
  bodyRows,
}: {
  title: string;
  text: string;
  bodyRows?: number;
}) {
  return (
    <PluginStatusPage
      title={title}
      text={text}
      color={COLORS.text.muted}
      bodyRows={bodyRows}
    />
  );
}

/** Shared sticky result page; pair with useDismissKeys to leave it. */
export function PluginResultPage({
  title,
  success,
  successText,
  errorText,
  bodyRows,
}: {
  title: string;
  success: boolean;
  successText: string;
  errorText: string;
  bodyRows?: number;
}) {
  const { t } = useTranslation();
  return (
    <PluginStatusPage
      title={title}
      text={success ? successText : errorText}
      color={success ? COLORS.success : COLORS.error}
      helpText={t('common:plugins.helpContinue')}
      bodyRows={bodyRows}
    />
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
