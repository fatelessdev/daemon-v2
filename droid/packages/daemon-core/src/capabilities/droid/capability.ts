import { hostname } from 'os';
import * as path from 'path';

import {
  DaemonDroidMethod,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import { getFactoryDirName } from '@factory/utils/environment';

import type { DroidCapability, DroidCapabilityHostDeps } from './types';

/** The OS host name without macOS's `.local` suffix; undefined when unset. */
function displayHostName(): string | undefined {
  const name = hostname().replace(/\.local$/i, '');
  return name.length > 0 ? name : undefined;
}

export function createDroidCapability(
  host: DroidCapabilityHostDeps = {}
): DroidCapability {
  return {
    methods: Object.values(DaemonDroidMethod),
    buildDeps: (toolbox) => ({
      env: toolbox.env,
      registry: toolbox.registry,
      pendingRequests: toolbox.pendingRequests,
      getConnectionHandler: toolbox.getConnectionHandler,
      ...host,
    }),
    load: async (deps) => {
      const { DroidRequestHandler } =
        await import('../../server/handlers/droid-request-handler');
      const { sessionIndexCache } =
        await import('../../server/handlers/session-index-cache');
      const { AutomationSyncService } =
        await import('../../automations/automation-sync-service');
      const { AttentionProducer } =
        await import('../../attention/AttentionProducer');
      const { CronRegistry, CronRuntime, SessionCronPromptRunner } =
        await import('../../crons');

      const attentionProducer = new AttentionProducer({
        pendingRequests: deps.pendingRequests,
        registry: deps.registry,
        runtimeAuthConfig: deps.env.runtimeAuthConfig,
        apiClient: deps.env.apiClient,
        homeDir: deps.env.homeDir,
        hostId: deps.env.machineId,
        machineName: displayHostName(),
        resolveSessionIndexEntry: async (sessionId) => {
          const entry = (await sessionIndexCache.getAll()).find(
            (candidate) => candidate.sessionId === sessionId
          );
          return entry
            ? {
                title: entry.title,
                cwd: entry.cwd,
                tags: entry.tags,
                callingSessionId: entry.callingSessionId,
              }
            : undefined;
        },
      });

      const automationSyncService = new AutomationSyncService({
        homeDir: deps.env.homeDir,
        machineId: deps.env.machineId,
        apiBaseUrl: deps.env.apiBaseUrl,
        runtimeAuthConfig: deps.env.runtimeAuthConfig,
        registry: deps.registry,
        getComputerId: deps.env.getRelayComputerId,
        releaseVersion: deps.env.releaseVersion,
      });
      // Run startup + periodic reconcile syncs (see AutomationSyncService.start).
      automationSyncService.start();

      const cronRegistry = new CronRegistry({
        cronsDir: path.join(deps.env.homeDir, getFactoryDirName(), 'crons'),
        onChange: (event) => deps.registry.broadcastCronStateChanged(event),
      });
      const cronPromptRunner = new SessionCronPromptRunner({
        getDroidClient: (sessionId) => deps.registry.getDroidClient(sessionId),
      });
      const cronRuntime = new CronRuntime({
        registry: cronRegistry,
        onSessionPrompt: (cron) => cronPromptRunner.runSessionPrompt(cron),
        canRegister: (cron) => cron.scope.type === 'session',
        ownsSession: (sessionId) =>
          deps.registry.getDroidClient(sessionId) !== undefined,
      });

      const handler = new DroidRequestHandler({
        ...deps,
        automationSyncService,
        attentionProducer,
        cronRegistry,
        cronRuntime,
        cronPromptRunner,
      });

      if (deps.env.machineType === MachineType.Local) {
        cronRuntime.start();
      }

      return handler;
    },
  };
}
