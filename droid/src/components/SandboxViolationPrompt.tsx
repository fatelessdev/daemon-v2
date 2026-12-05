/**
 * SandboxViolationPrompt — renders a sandbox violation confirmation prompt
 * with dynamic options based on violation type.
 *
 * Shows: path/domain, operation type, reason, and org-deny status.
 */

import { Box, Text } from 'ink';
import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import {
  ToolConfirmationOutcome,
  type SandboxViolationConfirmationDetails,
  type ToolConfirmationListItem,
} from '@factory/droid-sdk-core/protocol/droid';

import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { SelectableList } from '@/components/SelectableList';
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import { useDraft } from '@/hooks/permissionQueue';
import type { ApprovalDraft } from '@/hooks/types';
import { setLastSandboxPromptOutcome } from '@/sandbox/SandboxPermissionPrompt';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

// Approval surface: labels and violation details embed attacker-influenced
// strings (file paths, domains), so escape sequences must be stripped —
// including SGR, which could conceal (\x1b[8m) parts of the prompt.
function sanitizePromptText(text: string): string {
  return sanitizeTerminalDisplayText(text, { stripSgr: true });
}

interface SandboxViolationPromptProps {
  details: SandboxViolationConfirmationDetails;
  /** Emitted with the permission request; selection styling is derived below. */
  options: ToolConfirmationListItem[];
  toolUseId: string;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    approvedToolIds?: string[]
  ) => void | Promise<void>;
  isFocused?: boolean;
  width?: number;
  /** The queue entry's draft, which `useDraft` reads and writes. */
  draft?: ApprovalDraft;
}

export function SandboxViolationPrompt({
  details,
  options,
  toolUseId,
  onConfirm,
  isFocused = true,
  width = 60,
  draft,
}: SandboxViolationPromptProps) {
  const { t } = useTranslation();
  const [highlight, setHighlight] = useDraft(draft, 'highlight');
  const keypressProvider = useKeypressProvider();

  const promptOptions = useMemo(
    () =>
      options.map((option) => {
        const label = sanitizePromptText(option.label);
        return option.value === ToolConfirmationOutcome.Cancel
          ? {
              ...option,
              label,
              selectedColor: COLORS.highlightDanger,
              selectedPrefix: '✕ ',
            }
          : { ...option, label, selectedColor: COLORS.highlight };
      }),
    [options]
  );

  // The first answer is the one sent, and a failed send draws the prompt
  // anew from the draft: the highlight moves to that answer and then stays,
  // so the retry offers the grant that was sent.
  const answeredRef = useRef(false);
  const handleConfirm = async (outcome: ToolConfirmationOutcome) => {
    if (!answeredRef.current) {
      answeredRef.current = true;
      if (promptOptions.some((option) => option.value === outcome)) {
        setHighlight(outcome);
      }
    }
    setLastSandboxPromptOutcome(outcome);
    if (outcome === ToolConfirmationOutcome.Cancel) {
      await onConfirm(outcome, []);
    } else {
      await onConfirm(outcome, [toolUseId]);
    }
  };

  // Canonical menu-list selection over the emitted options (wraparound
  // arrows, Enter confirms, Esc denies). Char keys stay off: the old
  // hand-rolled handler had no j/k/q bindings.
  const { selectedIndex, hoverRow, pressRow } = useMenuListSelection({
    rows: promptOptions,
    rowKey: (option) => String(option.value),
    anchorKey: highlight,
    onIndexChange: (index) => {
      if (answeredRef.current) return;
      setHighlight(promptOptions[index]?.value);
    },
    wrapAround: true,
    onSelect: (option) => {
      void handleConfirm(option.value as ToolConfirmationOutcome);
    },
    onCancel: () => {
      void handleConfirm(ToolConfirmationOutcome.Cancel);
    },
    enableCharKeys: false,
    isActive: isFocused && keypressProvider.isEnabled,
  });

  const operationLabel =
    details.violationType === 'network'
      ? 'network access'
      : `${details.operationType} access`;

  const indent = 3;
  const contentWidth = Math.max(1, width - indent);

  return (
    <Box
      flexDirection="column"
      width={contentWidth}
      marginLeft={indent}
      marginTop={1}
    >
      <Text color={COLORS.highlightDanger} bold>
        {t('common:sandbox.violationHeader')}: {operationLabel}{' '}
        {t('common:sandbox.blocked')}
      </Text>
      <Box flexDirection="column" paddingLeft={2}>
        <Text wrap="wrap">{sanitizePromptText(details.target)}</Text>
        <Text wrap="wrap" color={COLORS.text.muted}>
          {sanitizePromptText(details.reason)}
        </Text>
        {details.isOrgDeny && (
          <Text color={COLORS.highlight} wrap="wrap">
            {t('common:sandbox.orgDenyWarning')}
          </Text>
        )}
      </Box>
      <SelectableList
        items={promptOptions}
        selectedIndex={selectedIndex}
        helpText="↑↓ to select, Enter to confirm, Esc to deny"
        width={contentWidth}
        marginTop={0}
        onItemPress={pressRow}
        onItemHover={hoverRow}
      />
    </Box>
  );
}
