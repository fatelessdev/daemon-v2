import { Box } from 'ink';
import { useContext } from 'react';

import { LanguageSelector } from '@/components/LanguageSelector';
import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The bare `/language` picker as a bottom pane (architecture §4 Picker variant).
 * Enter applies the locale (with a receipt) and closes; Esc cancels with no
 * change. The `/language <arg>` form applies directly with a receipt and opens
 * no pane.
 */
export function LanguageSelectorPane({
  height,
  onClose,
}: PaneComponentProps<PaneKind.Language>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  if (!wiring) {
    return <Box />;
  }
  return (
    <LanguageSelector
      paneHeight={height}
      onSelect={(locale) => {
        wiring.onLanguageSelect(locale);
        onClose();
      }}
      onCancel={onClose}
    />
  );
}
