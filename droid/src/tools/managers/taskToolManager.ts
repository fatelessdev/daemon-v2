import { EventEmitter } from 'events';
import * as fs from 'fs';

import { createTaskCliTool } from '@factory/droid-core/tools/definitions/cli/taskCli';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import {
  trackFileWatcher,
  untrackFileWatcher,
} from '@factory/runtime/settings';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getCustomDroidPaths } from '@/services/droids/CustomDroidRegistry';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import { getDroidState } from '@/tools/descriptions/taskToolDescription';
import { TaskCliExecutor } from '@/tools/executors/client/task-cli';
import { getTUIToolRegistry } from '@/tools/registry';

/**
 * Manages dynamic registration of the task tool based on available custom droids.
 * Watches custom droid directories and re-registers the tool whenever droids change.
 */
class TaskToolManager extends EventEmitter {
  private readonly toolRegistry = getTUIToolRegistry();

  private disposed = false;

  private isRegistered = false;

  private projectWatcher: fs.FSWatcher | null = null;

  private personalWatcher: fs.FSWatcher | null = null;

  private debounceTimer: NodeJS.Timeout | null = null;

  private isInitialized = false;

  private refreshPromise: Promise<void> | null = null;

  private refreshRequested = false;

  /**
   * The remote-execution flag value the current Task registration was built
   * with, so a later flag change (async remote fetch) can be reconciled by
   * re-registering instead of leaving a schema/description that disagrees
   * with the companion computer tools.
   */
  private appliedRemoteExecution: boolean | null = null;

  /**
   * Initialize the manager by performing an initial registration check and setting up watchers.
   */
  async initialize(): Promise<void> {
    if (this.disposed) return;
    if (this.isInitialized) {
      return this.refreshPromise ?? Promise.resolve();
    }

    await this.requestRegistrationRefresh();

    if (this.disposed) return;
    if (!this.isInitialized) {
      this.setupFileWatching();
      this.isInitialized = true;
    }
  }

  /**
   * Re-register the Task tool when the given remote-execution flag value
   * differs from the one the current registration was built with.
   */
  async reconcileRemoteExecution(enabled: boolean): Promise<void> {
    if (
      this.isInitialized &&
      this.refreshPromise === null &&
      this.appliedRemoteExecution === enabled
    ) {
      return;
    }
    await this.requestRegistrationRefresh();
  }

  /**
   * Shutdown the manager, disposing watchers and unregistering the tool if necessary.
   */
  async shutdown(): Promise<void> {
    this.disposed = true;
    this.refreshRequested = false;
    logInfo('[Tool] Task tool manager shutting down');

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    for (const watcher of [this.projectWatcher, this.personalWatcher]) {
      if (!watcher) continue;
      untrackFileWatcher(watcher);
      watcher.close();
    }
    this.projectWatcher = null;
    this.personalWatcher = null;

    if (this.isRegistered) {
      await this.unregisterTaskTool();
    }

    this.isInitialized = false;
    this.appliedRemoteExecution = null;
  }

  /**
   * Check current droid availability and register/unregister the tool accordingly.
   */
  private async updateToolRegistration(): Promise<void> {
    // Capture the flag once so the description (remote section) and the
    // schema (machine_name) are always built from the same value.
    const enableRemoteExecution =
      getExecRuntimeConfig().isSubagentsRemoteExecutionEnabled();
    const { count: droidCount, description } = await getDroidState({
      enableRemoteExecution,
    });
    if (this.disposed) return;

    Metrics.addToCounter(Metric.CUSTOM_DROID_LOADED_COUNT, droidCount, {
      context: 'tool_registry',
    });

    const hasDroids = droidCount > 0;

    if (hasDroids) {
      await this.registerTaskTool(description, enableRemoteExecution);
    } else if (this.isRegistered) {
      await this.unregisterTaskTool();
    }
    this.appliedRemoteExecution = enableRemoteExecution;
  }

  private requestRegistrationRefresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.refreshRequested = true;
    if (!this.refreshPromise) {
      this.refreshPromise = this.drainRegistrationRefreshes().finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }

  private async drainRegistrationRefreshes(): Promise<void> {
    while (this.refreshRequested) {
      this.refreshRequested = false;
      await this.updateToolRegistration();
    }
  }

  private async registerTaskTool(
    description: string | null,
    enableRemoteExecution: boolean
  ): Promise<void> {
    if (!description) {
      logWarn(
        '[Tool] No Task tool description available, skipping registration'
      );
      return;
    }

    const tool = createTaskCliTool({
      description,
      enableRemoteExecution,
    });
    this.toolRegistry.register({
      tool,
      executorFactory: () => new TaskCliExecutor(),
    });

    const wasRegistered = this.isRegistered;
    this.isRegistered = true;
    this.emit(wasRegistered ? 'tool-description-updated' : 'tool-registered');
    logInfo('[Tool] Task tool registration applied', {
      state: wasRegistered ? 'updated' : 'registered',
    });
  }

  private async unregisterTaskTool(): Promise<void> {
    this.toolRegistry.unregisterTool('task-cli');
    this.isRegistered = false;
    this.emit('tool-unregistered');

    logInfo('[Tool] Task tool unregistered successfully');
  }

  private setupFileWatching(): void {
    const { project, personal } = getCustomDroidPaths();

    if (fs.existsSync(project)) {
      try {
        this.projectWatcher = fs.watch(
          project,
          this.handleFileChange.bind(this, 'project')
        );
        trackFileWatcher(this.projectWatcher);
        logInfo('[Tool] Watching project droid directory', {
          path: project,
        });
      } catch (error) {
        logWarn('[Tool] Failed to watch project droid directory', {
          error,
          path: project,
        });
      }
    }

    if (fs.existsSync(personal)) {
      try {
        this.personalWatcher = fs.watch(
          personal,
          this.handleFileChange.bind(this, 'personal')
        );
        trackFileWatcher(this.personalWatcher);
        logInfo('[Tool] Watching personal droid directory', {
          path: personal,
        });
      } catch (error) {
        logWarn('[Tool] Failed to watch personal droid directory', {
          error,
          path: personal,
        });
      }
    }
  }

  private handleFileChange(
    location: 'project' | 'personal',
    eventType: string,
    filename: string | null
  ): void {
    if (this.disposed || !filename?.endsWith('.md')) {
      return;
    }

    logInfo('[Tool] Droid file change detected', {
      location,
      type: eventType,
      name: filename,
    });

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }

    this.debounceTimer = setTimeout(() => {
      this.requestRegistrationRefresh().catch((error) => {
        logException(
          error,
          '[Tool] Failed to update Task tool registration after droid file change'
        );
      });

      this.emit('droids-changed');
    }, 500);
  }

  isTaskToolRegistered(): boolean {
    return this.isRegistered;
  }
}

let managerInstance: TaskToolManager | null = null;
let initializationPromise: Promise<void> | null = null;
interface TaskToolManagerState {
  manager: TaskToolManager;
  initializationPromise: Promise<void> | null;
}

const taskToolManagerStateDescriptor = createAgentServiceDescriptor({
  name: 'TaskToolManagerState',
  lifecycle: 'cwd',
  create: (): TaskToolManagerState => ({
    manager: new TaskToolManager(),
    initializationPromise: null,
  }),
  dispose: async (state: TaskToolManagerState) => {
    await state.manager.shutdown();
  },
});

function getTaskToolManagerState(): TaskToolManagerState | undefined {
  return getAgentScopedService(taskToolManagerStateDescriptor);
}

function getTaskToolManager(): TaskToolManager {
  const scoped = getTaskToolManagerState();
  if (scoped) {
    return scoped.manager;
  }
  if (!managerInstance) {
    managerInstance = new TaskToolManager();
  }
  return managerInstance;
}

export function initializeTaskToolManager(): Promise<void> {
  const scoped = getTaskToolManagerState();
  if (scoped) {
    scoped.initializationPromise ??= scoped.manager
      .initialize()
      .catch((error) => {
        scoped.initializationPromise = null;
        throw error;
      });
    return scoped.initializationPromise;
  }
  if (!initializationPromise) {
    initializationPromise = getTaskToolManager()
      .initialize()
      .catch((error) => {
        initializationPromise = null;
        throw error;
      });
  }

  return initializationPromise;
}

/**
 * Re-register the Task tool if `enabled` differs from the flag value its
 * current registration was built with. No-op before initialization: the
 * initial registration reads the already-seeded flag itself.
 */
export function reconcileTaskToolRemoteExecution(
  enabled: boolean
): Promise<void> {
  return getTaskToolManager().reconcileRemoteExecution(enabled);
}
