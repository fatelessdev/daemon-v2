import { hostname } from 'os';
import * as path from 'path';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  COMPUTER_LOOP_LIFETIME_MS,
  DaemonDroidMethod,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  findSessionFilePath,
  readValidatedSessionOrganizationId,
} from '@factory/runtime/session-paths';
import { getFactoryDirName } from '@factory/utils/environment';
import { isErrnoException } from '@factory/utils/errors';
import {
  getMissionV2SessionTagMetadata,
  isMissionV2ToolMessagingOn,
  isOwnMissionV2Orchestrator,
} from '@factory/utils/session';

import {
  CHECK_IN_MESSAGE,
  CHECK_IN_MESSAGE_TOOL_MESSAGING,
} from '../../check-ins/constants';

import type { DroidCapability, DroidCapabilityHostDeps } from './types';

function sessionTranscriptPath(sessionId: string): string | null {
  return findSessionFilePath({
    factoryHome: getFactoryHome(),
    factoryDirName: getFactoryDirName(),
    sessionId,
  });
}

/** The OS host name without macOS's `.local` suffix; undefined when unset. */
function displayHostName(): string | undefined {
  const name = hostname().replace(/\.local$/i, '');
  return name.length > 0 ? name : undefined;
}

export function createDroidCapability(
  host: DroidCapabilityHostDeps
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
      const { CheckInTimers, readTranscriptTail } =
        await import('../../check-ins/CheckInTimers');

      const attentionProducer = new AttentionProducer({
        pendingRequests: deps.pendingRequests,
        registry: deps.registry,
        runtimeAuthConfig: deps.env.runtimeAuthConfig,
        apiClient: deps.env.apiClient,
        homeDir: deps.env.homeDir,
        hostId: deps.env.machineId,
        machineName: displayHostName(),
        // The hosted session's state carries the runtime settings overlay
        // its worker reads; once it is unloaded, only the tags, the
        // directory and the daemon-wide setting are left to ask.
        resolveSessionCloudSyncIneligibility: (sessionId) =>
          DroidRequestHandler.resolveSessionContentsCloudSyncIneligibility(
            sessionId,
            deps.registry.getSessionState(sessionId)
          ),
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
                organizationId: entry.organizationId,
              }
            : undefined;
        },
        // The transcript's first line carries the organization claim from
        // the session's first write, so a session the index listing does
        // not hold (still empty, or a `/btw` fork) files correctly too.
        resolveSessionOrganizationId: async (sessionId) => {
          const sessionPath = sessionTranscriptPath(sessionId);
          if (!sessionPath) {
            return undefined;
          }
          try {
            return await readValidatedSessionOrganizationId(sessionPath);
          } catch (error) {
            if (isErrnoException(error) && error.code === 'ENOENT') {
              return undefined;
            }
            throw error;
          }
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
        // A Computer wakes for every loop boundary, so only there does a
        // forgotten loop keep running unattended.
        sessionCronLifetimeMs: deps.registry.isComputerHosted()
          ? COMPUTER_LOOP_LIFETIME_MS
          : undefined,
        onChange: (event) => deps.registry.broadcastCronStateChanged(event),
      });
      deps.registry.hasRunnableLoop = (sessionId) =>
        cronRegistry
          .listRuntimeCrons()
          .some((cron) => cron.scope.sessionId === sessionId);
      // Loops and check-ins share one runner, so queue deletion and worker
      // teardown settle both. A check-in opens its session on every machine
      // that schedules; a loop only on a Computer.
      const cronPromptRunner = new SessionCronPromptRunner({
        getDroidClient: (sessionId) => deps.registry.getDroidClient(sessionId),
        openSession: deps.openCronSession,
      });
      const loopsOpenSessions = deps.env.machineType === MachineType.Computer;
      const cronRuntime = new CronRuntime({
        registry: cronRegistry,
        beforeSync: () => {
          for (const sessionId of deps.registry.getAllSessionIds()) {
            void deps.registry
              .acquireSessionHostLock(sessionId)
              .finally(() =>
                deps.registry.releaseUnusedSessionHostLock(sessionId)
              );
          }
        },
        onSessionPrompt: (cron, fireId, canSend) =>
          cronPromptRunner.runSessionPrompt(cron, fireId, canSend, {
            canOpen: loopsOpenSessions,
          }),
        onFireEnded: (cronId, fireId) =>
          cronPromptRunner.forgetFire(cronId, fireId),
        canRegister: (cron) =>
          !deps.registry.isSessionHostedElsewhere(cron.scope.sessionId),
        ownsSession: (sessionId) =>
          !deps.registry.isSessionHostedElsewhere(sessionId) &&
          (deps.registry.getDroidClient(sessionId) !== undefined ||
            (loopsOpenSessions && deps.openCronSession !== undefined)),
        isSessionClosing: (sessionId) =>
          deps.registry.isSessionClosing(sessionId),
        // A Computer woke to run the boundary, however late it resumed.
        lateDeliveryWindowMs: deps.registry.isComputerHosted()
          ? COMPUTER_LOOP_LIFETIME_MS
          : undefined,
      });
      // Requests served before the host commits its startup sync the runtime
      // too; it stays stopped, firing nothing a rolled-back start would leave
      // half done, until the host calls `startCronRuntime()`.
      cronRuntime.stop();

      // The timers read session tags through the handler they are passed to.
      let handler: InstanceType<typeof DroidRequestHandler> | undefined;
      const checkInTimers = new CheckInTimers({
        filePath: path.join(
          deps.env.homeDir,
          getFactoryDirName(),
          'check-in-timers.json'
        ),
        delayMs: deps.checkInDelayMsOverride,
        isEnabled: () => getFlag(FactoryFeatureFlags.WorkstreamCheckIn),
        isOrchestrator: (sessionId) =>
          isOwnMissionV2Orchestrator(
            sessionId,
            handler?.getSessionTags(sessionId)
          ),
        isArchived: (sessionId) =>
          DroidRequestHandler.isSessionArchived(sessionId),
        ownsSession: (sessionId) =>
          !deps.registry.isSessionHostedElsewhere(sessionId) &&
          (deps.registry.getDroidClient(sessionId) !== undefined ||
            deps.openCronSession !== undefined),
        getWorkingState: (sessionId) =>
          deps.registry.getSessionState(sessionId)?.workingState,
        hasPendingPrompt: (sessionId) =>
          deps.pendingRequests.hasUnansweredRequestInThread(sessionId),
        readTranscript: (sessionId) =>
          readTranscriptTail(sessionTranscriptPath(sessionId)),
        deliver: async (sessionId, canSend) => {
          const outcome = await cronPromptRunner.runPrompt({
            key: `check-in:${sessionId}`,
            sessionId,
            // Read from the tag the hidden-reply rule reads, so the prompt
            // asks for MessageUser exactly when a plain reply is not shown.
            prompt: isMissionV2ToolMessagingOn(
              getMissionV2SessionTagMetadata(handler?.getSessionTags(sessionId))
            )
              ? CHECK_IN_MESSAGE_TOOL_MESSAGING
              : CHECK_IN_MESSAGE,
            canSend,
          });
          return outcome.status === 'delivered';
        },
      });

      handler = new DroidRequestHandler({
        ...deps,
        automationSyncService,
        attentionProducer,
        cronRegistry,
        cronRuntime,
        cronPromptRunner,
        checkInTimers,
      });

      return handler;
    },
  };
}
