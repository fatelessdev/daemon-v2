import { Box } from 'ink';
import { useContext } from 'react';

import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import { ThemeSelector } from '@/components/ThemeSelector';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/themes` picker as a bottom pane (architecture §4 Picker variant).
 * Enter safe-applies the theme (with a receipt) and closes; Esc cancels with no
 * change. Because the entry is `ownsInput`, `PaneHost` routes Esc to
 * `ThemeSelector`'s own cancel handler, leaving no "Request cancelled by user"
 * line.
 */
export function ThemeSelectorPane({
  onClose,
}: PaneComponentProps<PaneKind.Themes>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  if (!wiring) {
    return <Box />;
  }
  return (
    <ThemeSelector
      onThemeSelect={(themeName) => {
        if (!wiring.onThemeSelect(themeName)) {
          return false;
        }
        onClose();
        return true;
      }}
      onThemeChanged={wiring.redraw}
      onCancel={onClose}
    />
  );
}
