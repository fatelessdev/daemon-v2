import z from 'zod';

import { SettingsLevel } from '../../settings';
import { JsonRpcBaseRequestSchema } from '../../shared';
import {
  filterInvalidArrayEntries,
  readableListSchema,
} from '../../shared/schemas';
import { DaemonDroidMethod } from './enums';

const GitRefSchema = z.string().trim().min(1);
const GitShaSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/i, 'Expected a full 40-character Git commit SHA');
const MarketplaceSourceSchema = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('github'),
    repo: z.string(),
    ref: GitRefSchema.optional(),
    sha: GitShaSchema.optional(),
  }),
  z.object({
    source: z.literal('url'),
    url: z.string(),
    ref: GitRefSchema.optional(),
    sha: GitShaSchema.optional(),
  }),
  z.object({
    source: z.literal('local'),
    path: z.string(),
  }),
  z.object({
    source: z.literal('git-subdir'),
    url: z.string(),
    path: z.string(),
    ref: GitRefSchema.optional(),
    sha: GitShaSchema.optional(),
  }),
]);

// ── LIST_AVAILABLE_PLUGINS ───────────────────────────────────────────

const DaemonListAvailablePluginsRequestParamsSchema = z.object({
  sessionId: z.string(),
});

export const DaemonListAvailablePluginsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LIST_AVAILABLE_PLUGINS),
    params: DaemonListAvailablePluginsRequestParamsSchema,
  });

export const DaemonListAvailablePluginsResultSchema = z.object({
  plugins: z.array(
    z.object({
      name: z.string(),
      marketplace: z.string(),
      description: z.string().optional(),
    })
  ),
});

// ── LIST_INSTALLED_PLUGINS ───────────────────────────────────────────

const DaemonListInstalledPluginsRequestParamsSchema = z.object({
  sessionId: z.string(),
  scope: z.string().optional(),
});

export const DaemonListInstalledPluginsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LIST_INSTALLED_PLUGINS),
    params: DaemonListInstalledPluginsRequestParamsSchema,
  });

export const DaemonListInstalledPluginsResultSchema = z.object({
  plugins: filterInvalidArrayEntries(
    z.object({
      id: z.string(),
      scope: z.string(),
      version: z.string(),
      installPath: z.string(),
      installedAt: z.string(),
      lastUpdated: z.string(),
      source: z.string(),
      // Optional for back-compat with daemons that omit status capabilities.
      // `active` distinguishes enabled state; `managed` blocks local toggles.
      active: z.boolean().optional(),
      managed: z.boolean().optional(),
      reason: z
        .enum(['enabled', 'not enabled', 'unknown'])
        .optional()
        .catch(undefined),
    })
  ),
  // Optional for back-compat with daemons that predate load warnings.
  // `component` is a plain string so a component kind added later still shows.
  loadWarnings: readableListSchema(
    z.object({
      pluginId: z.string(),
      component: z.string(),
      error: z.string(),
    })
  )
    .optional()
    .catch(undefined),
});

// ── INSTALL_PLUGIN ───────────────────────────────────────────────────

const DaemonInstallPluginRequestParamsSchema = z.object({
  sessionId: z.string(),
  marketplace: z.string(),
  pluginName: z.string(),
  scope: z.string(),
});

export const DaemonInstallPluginRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonDroidMethod.INSTALL_PLUGIN),
    params: DaemonInstallPluginRequestParamsSchema,
  }
);

export const DaemonInstallPluginResultSchema = z.object({
  success: z.boolean(),
  pluginId: z.string().optional(),
  error: z.string().optional(),
});

// ── UNINSTALL_PLUGIN ─────────────────────────────────────────────────

const DaemonUninstallPluginRequestParamsSchema = z.object({
  sessionId: z.string(),
  pluginId: z.string(),
  scope: z.string(),
});

export const DaemonUninstallPluginRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.UNINSTALL_PLUGIN),
    params: DaemonUninstallPluginRequestParamsSchema,
  });

export const DaemonUninstallPluginResultSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

// ── SET_PLUGIN_ENABLED ───────────────────────────────────────────────

const DaemonSetPluginEnabledRequestParamsSchema = z.object({
  sessionId: z.string(),
  pluginId: z.string(),
  scope: z.string(),
  enabled: z.boolean(),
});

export const DaemonSetPluginEnabledRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.SET_PLUGIN_ENABLED),
    params: DaemonSetPluginEnabledRequestParamsSchema,
  });

export const DaemonSetPluginEnabledResultSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

// ── UPDATE_PLUGIN ────────────────────────────────────────────────────

const DaemonUpdatePluginRequestParamsSchema = z.object({
  sessionId: z.string(),
  pluginId: z.string().optional(),
  scope: z.string().optional(),
});

export const DaemonUpdatePluginRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.UPDATE_PLUGIN),
  params: DaemonUpdatePluginRequestParamsSchema,
});

export const DaemonUpdatePluginResultSchema = z.object({
  results: z.array(
    z.object({
      pluginId: z.string(),
      success: z.boolean(),
      error: z.string().optional(),
    })
  ),
});

// ── LIST_MARKETPLACES ────────────────────────────────────────────────

const DaemonListMarketplacesRequestParamsSchema = z.object({
  sessionId: z.string(),
});

export const DaemonListMarketplacesRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.LIST_MARKETPLACES),
    params: DaemonListMarketplacesRequestParamsSchema,
  });

// Redacted marketplace source shape for RPC responses. Unlike
// `MarketplaceSourceSchema`, this intentionally omits filesystem paths for
// `local` sources and expects URLs for `url` / `git-subdir` sources to be
// scrubbed of credential userinfo before crossing the RPC boundary.
const RedactedMarketplaceSourceSchema = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('github'),
    repo: z.string(),
  }),
  z.object({
    source: z.literal('url'),
    url: z.string(),
  }),
  z.object({
    source: z.literal('local'),
  }),
  z.object({
    source: z.literal('git-subdir'),
    url: z.string(),
    path: z.string(),
  }),
]);

export const DaemonListMarketplacesResultSchema = z.object({
  marketplaces: filterInvalidArrayEntries(
    z.object({
      name: z.string(),
      displayName: z.string().optional(),
      source: RedactedMarketplaceSourceSchema,
      pluginCount: z.number(),
      autoUpdate: z.boolean(),
      // Set when org or project settings declare the marketplace, in which
      // case removing it locally cannot stick.
      provisionedBy: z
        .enum([SettingsLevel.Org, SettingsLevel.Project])
        .optional()
        .catch(undefined),
      // Whether the daemon resolved this marketplace as locally removable.
      // Absent from daemons that predate provenance reporting, so clients must
      // withhold removal rather than infer it from a missing provisionedBy.
      removable: z.boolean().optional(),
    })
  ),
});

// ── ADD_MARKETPLACE ──────────────────────────────────────────────────

const DaemonAddMarketplaceRequestParamsSchema = z.object({
  sessionId: z.string(),
  source: MarketplaceSourceSchema,
});

export const DaemonAddMarketplaceRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.ADD_MARKETPLACE),
    params: DaemonAddMarketplaceRequestParamsSchema,
  });

export const DaemonAddMarketplaceResultSchema = z.object({
  success: z.boolean(),
  name: z.string().optional(),
  error: z.string().optional(),
});

// ── REMOVE_MARKETPLACE ───────────────────────────────────────────────

const DaemonRemoveMarketplaceRequestParamsSchema = z.object({
  sessionId: z.string(),
  name: z.string(),
});

export const DaemonRemoveMarketplaceRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.REMOVE_MARKETPLACE),
    params: DaemonRemoveMarketplaceRequestParamsSchema,
  });

export const DaemonRemoveMarketplaceResultSchema = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});

// ── UPDATE_MARKETPLACE ───────────────────────────────────────────────

const DaemonUpdateMarketplaceRequestParamsSchema = z.object({
  sessionId: z.string(),
  name: z.string().optional(),
});

export const DaemonUpdateMarketplaceRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.UPDATE_MARKETPLACE),
    params: DaemonUpdateMarketplaceRequestParamsSchema,
  });

export const DaemonUpdateMarketplaceResultSchema = z.object({
  results: z.array(
    z.object({
      name: z.string(),
      success: z.boolean(),
      error: z.string().optional(),
    })
  ),
});
