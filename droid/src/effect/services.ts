import * as Context from 'effect/Context';

import type { ConfigDiagnosticsService } from '@/effect/types';

// Effect wrappers around shared impure CLI implementations. Commands depend on
// these services instead of the globals, so tests provide a layer instead of
// mocking modules, and a wrapper can later own its state without changing
// its callers.

export const ConfigDiagnostics = Context.Service<
  'Cli/ConfigDiagnostics',
  ConfigDiagnosticsService
>('Cli/ConfigDiagnostics');
