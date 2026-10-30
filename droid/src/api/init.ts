/**
 * Early API initialization module.
 * Import this BEFORE any module that uses SettingsManager or droidApi.
 *
 * This module:
 * 1. Initializes environment (required for API config)
 * 2. Configures Factory API globally
 *
 * Imports must stay static and the init calls synchronous: a top-level await
 * here lets sibling static imports evaluate while this module is suspended,
 * so any module-scope environment read (e.g. a singleton constructed at
 * import) races initializeEnvironment(). Laziness belongs to the consumers,
 * which all reach this module through `await import('@/api/init')`.
 */
import { configureFactoryApi } from '@factory/droid-core/api/config';

import { getFactoryApiConfig } from '@/api/config';
import { initializeEnvironment } from '@/environment';

// Initialize environment first (required for getFactoryApiConfig)
initializeEnvironment();

// Configure API globally - must happen before any SettingsManager usage
configureFactoryApi(getFactoryApiConfig());
