import { createTaskCliTool } from '@factory/droid-core/tools/definitions/cli/taskCli';
import { logInfo, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { countAvailableDroids } from '@/tools/descriptions/taskToolDescription';
import { TaskCliExecutor } from '@/tools/executors/client/task-cli';
import { getTUIToolRegistry } from '@/tools/registry';

/**
 * Registers Task once per runtime scope. The description the model reads is
 * composed from the session each turn, so one registration serves every
 * session.
 */
class TaskToolManager {
  private readonly toolRegistry = getTUIToolRegistry();

  private disposed = false;

  // Registers before its first await: hydration registers other tools across
  // awaits, so a registration that waited on I/O would land at a different
  // catalog position depending on how fast that I/O settled.
  async initialize(): Promise<void> {
    if (this.disposed) return;
    this.toolRegistry.register({
      tool: createTaskCliTool(),
      executorFactory: () => new TaskCliExecutor(),
    });
    logInfo('[Tool] Task tool registration applied', { state: 'registered' });

    const count = await countAvailableDroids();
    if (this.disposed) return;
    Metrics.addToCounter(Metric.CUSTOM_DROID_LOADED_COUNT, count, {
      context: 'tool_registry',
    });
  }

  async shutdown(): Promise<void> {
    this.disposed = true;
    logInfo('[Tool] Task tool manager shutting down');

    this.toolRegistry.unregisterTool('task-cli');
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
