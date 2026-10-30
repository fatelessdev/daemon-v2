import { CLI_JSONRPC_CHILD_SPAWN_LATENCY_METRIC } from './constants.js';
import { defaultExecCoreDeps } from './default-deps.js';
import { DroidProcessMode } from './enums.js';
import { ConnectionError } from './errors.js';
import { decodeDroidMessage } from './message-transport.js';
import { resolveExecCoreDeps } from './observability-adapter.js';
import { DroidProcessManager } from './process-manager.js';

import type {
  EnvironmentResolver,
  ExecCoreDeps,
  Logger,
  ManagedProcess,
  Metrics,
  ProcessTransportSpawnOptions,
} from './types.js';
import type { DroidClientTransport } from '@factory/droid-sdk-core/protocol/droid';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

/**
 * Waits for a child the runtime has not started yet. A spawn that fails
 * asynchronously, for example in a missing working directory, returns a child
 * without a pid and emits 'error' on a later tick. Without this wait the
 * failure first shows up as an unwritable stdin on the first send().
 *
 * The managed process classifies the failure with its resolved spawn context
 * and reports it through onError; connect() installs the caller's handler
 * after this resolves.
 */
async function waitForSpawn(managedProcess: ManagedProcess): Promise<void> {
  try {
    await new Promise<void>((resolve, reject) => {
      managedProcess.onError(reject);
      managedProcess.childProcess.once('spawn', () => resolve());
    });
  } catch (error) {
    await managedProcess.close();
    throw error;
  }
}

/**
 * Exchanges typed client messages over a spawned Droid process, owning the
 * stdio JSON codec and delegating process lifecycle to DroidProcessManager.
 */
export class ProcessTransport implements DroidClientTransport {
  private managedProcess: ManagedProcess | null = null;

  private processManager: DroidProcessManager;

  private options: ProcessTransportSpawnOptions;

  // Store handlers that may be registered before connect() is called
  private messageHandler: ((message: JsonRpcMessage) => void) | null = null;

  private readonly logger: Logger;

  private readonly handleMessage = (frame: string): void => {
    const message = decodeDroidMessage(frame, this.logger);
    if (message) this.messageHandler?.(message);
  };

  private errorHandler: ((error: Error) => void) | null = null;

  private metrics: Metrics;

  private environmentResolver: EnvironmentResolver;

  constructor(
    options: ProcessTransportSpawnOptions = {},
    deps: ExecCoreDeps = defaultExecCoreDeps
  ) {
    this.options = options;
    const resolved = resolveExecCoreDeps(options.observability, deps);
    this.logger = resolved.logger;
    this.metrics = resolved.metrics;
    this.environmentResolver = resolved.environmentResolver;
    this.processManager = new DroidProcessManager(
      {
        observability: options.observability,
      },
      deps
    );
  }

  async connect(): Promise<void> {
    // Check if already connected (managedProcess exists AND is still connected)
    // This allows reconnection after unexpected exit without calling close()
    if (this.managedProcess && this.managedProcess.isConnected) {
      throw new ConnectionError('Transport already connected');
    }

    const config = {
      execPath: this.options.droidExecPath,
      isDevelopment: this.options.isDevelopment,
      mode: DroidProcessMode.StreamJsonRpc,
      cwd: this.options.cwd,
      env: this.options.env,
      trustedEnv: {
        ...(this.options.runtimeSettingsAuthority
          ? this.environmentResolver.buildRuntimeSettingsAuthorityEnv(
              this.options.runtimeSettingsAuthority
            )
          : {}),
        ...this.options.trustedEnv,
      },
      extraArgs: this.options.droidExecExtraArgs,
      enableIpc: this.options.enableIpc,
      stdio: this.options.stdio,
    };

    // The Job Object spawn race that motivated the retry wrapper only exists
    // on Windows (FAC-19070). On other platforms use the plain synchronous
    // spawn so we don't incur the grace-period observer.
    const spawnStart = performance.now();
    let spawnOutcome: 'success' | 'error' = 'error';
    let managedProcess: ManagedProcess;
    try {
      if (process.platform === 'win32') {
        managedProcess =
          await this.processManager.spawnWithWindowsRetry(config);
      } else {
        managedProcess = this.processManager.spawn(config);
        // Only a failed spawn leaves the pid unset. Waiting only then keeps a
        // successful connect synchronous, so a concurrent connect() still sees
        // this process and fails with "already connected".
        if (managedProcess.childProcess.pid === undefined) {
          await waitForSpawn(managedProcess);
        }
      }
      spawnOutcome = 'success';
    } finally {
      this.metrics.recordDuration(
        CLI_JSONRPC_CHILD_SPAWN_LATENCY_METRIC,
        performance.now() - spawnStart,
        { outcome: spawnOutcome, source: 'process_transport' }
      );
    }

    try {
      this.options.onSpawned?.(managedProcess.childProcess);
    } catch (error) {
      await managedProcess.close();
      throw error;
    }
    this.managedProcess = managedProcess;

    // Apply any handlers that were registered before connect()
    if (this.messageHandler) {
      this.managedProcess.onMessage(this.handleMessage);
    }
    if (this.errorHandler) {
      this.managedProcess.onError(this.errorHandler);
    }
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (!this.managedProcess) {
      throw new ConnectionError('Transport not connected');
    }
    return await this.managedProcess.send(JSON.stringify(message));
  }

  onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.messageHandler = handler;
    if (this.managedProcess) {
      this.managedProcess.onMessage(this.handleMessage);
    }
  }

  onError(handler: (error: Error) => void): void {
    this.errorHandler = handler;
    if (this.managedProcess) {
      this.managedProcess.onError(handler);
    }
  }

  async close(): Promise<void> {
    if (this.managedProcess) {
      await this.managedProcess.close();
      this.managedProcess = null;
    }
  }

  get isConnected(): boolean {
    return this.managedProcess?.isConnected ?? false;
  }

  getManagedProcess(): ManagedProcess | null {
    return this.managedProcess;
  }
}
