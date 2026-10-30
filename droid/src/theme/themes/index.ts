import { BuiltInThemeName } from '@factory/common/theme/enums';

import { factoryDark } from '@/theme/themes/factory-dark';
import { factoryLight } from '@/theme/themes/factory-light';
import type { DroidTheme } from '@/theme/types';

// eslint-disable-next-line no-barrel-files/no-barrel-files
export { factoryDark };

/** All built-in themes keyed by name */
// eslint-disable-next-line factory/constants-file-organization
export const builtInThemes: Record<string, DroidTheme> = {
  [BuiltInThemeName.FactoryDark]: factoryDark,
  [BuiltInThemeName.FactoryLight]: factoryLight,
};
