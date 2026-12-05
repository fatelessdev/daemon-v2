import { DroidClientError } from '@factory/droid-sdk-core/errors';
import { Metrics, Metric } from '@factory/logging';

import { DroidProcessMode } from './enums';
import { DroidConnectionEndedError } from './errors';
import { buildFactoryRuntimeSettingsAuthorityEnv } from './factory-deps';
import { decodeDroidMessage } from './message-transport';
import { DroidProcessManager } from './process-manager';

import type { ManagedProcess, ProcessTransportSpawnOptions } from './types';
import type { DroidClientTransport } from '@factory/droid-sdk-core/protocol/droid';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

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

  private readonly handleMessage = (frame: string): void => {
    const message = decodeDroidMessage(frame);
    if (message) this.messageHandler?.(message);
  };

  private errorHandler: ((error: Error) => void) | null = null;

  constructor(options: ProcessTransportSpawnOptions = {}) {
    this.options = options;
    this.processManager = new DroidProcessManager();
  }

  async connect(): Promise<void> {
    // Check if already connected (managedProcess exists AND is still connected)
    // This allows reconnection after unexpected exit without calling close()
    if (this.managedProcess && this.managedProcess.isConnected) {
      throw new DroidClientError('Transport already connected');
    }

    const config = {
      execPath: this.options.droidExecPath,
      isDevelopment: this.options.isDevelopment,
      mode: DroidProcessMode.StreamJsonRpc,
      cwd: this.options.cwd,
      env: this.options.env,
      trustedEnv: {
        ...(this.options.runtimeSettingsAuthority
          ? buildFactoryRuntimeSettingsAuthorityEnv(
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
    let managedProcess: ManagedProcess | undefined;
    try {
      if (process.platform === 'win32') {
        managedProcess =
          await this.processManager.spawnWithWindowsRetry(config);
      } else {
        const spawned = this.processManager.spawn(config);
        managedProcess = spawned;
        // Only a failed spawn leaves the pid unset. Waiting only then keeps a
        // successful connect synchronous, so a concurrent connect() still sees
        // this process and fails with "already connected".
        if (spawned.childProcess.pid === undefined) {
          await spawned.waitForSpawn();
        }
      }
      spawnOutcome = 'success';
    } catch (error) {
      await managedProcess?.close();
      // Deliberate report-then-throw, an exception to EH-004 in
      // docs/error-handling.md: a DroidConnectionEndedError is a transport
      // fault no handler has seen yet, so the client's handler reports it here
      // and callers that test isDroidConnectionEnded stay quiet. A caller that
      // reports it anyway reports it twice. Any other startup error stays the
      // caller's to report.
      if (error instanceof DroidConnectionEndedError) {
        this.errorHandler?.(error);
      }
      throw error;
    } finally {
      Metrics.addToCounter(
        Metric.CLI_JSONRPC_CHILD_SPAWN_LATENCY,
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
      throw new DroidConnectionEndedError('Transport not connected');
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
