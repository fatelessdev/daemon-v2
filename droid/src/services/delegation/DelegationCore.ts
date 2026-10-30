import { DelegationSession } from '@factory/daemon-sdk/delegation';
import { MetaError } from '@factory/logging/errors';
import { getAuthTokenOrThrow } from '@factory/runtime/auth';

import { getRuntimeAuthConfig } from '@/environment';
import {
  convertAttachmentsToBase64Images,
  loadImagePathsAsBase64Images,
} from '@/exec/imageAttachments';
import { getRemoteComputerDaemonService } from '@/services/daemon/RemoteComputerDaemonService';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { ChildRunnerAdapter } from '@/services/daemon/types';
import { assertValidStructuredOutputFormat } from '@/utils/structuredOutput';
import { generateUUID } from '@/utils/uuid';

import type { Computer } from '@factory/common/api/v0/computers';
import type { DaemonSessionController } from '@factory/daemon-sdk';

/**
 * Machine-independent session lifecycle for delegation tools. Callers own
 * prompts, session policy, and task bookkeeping; existing daemon services own
 * connections, shared session state, and notification delivery.
 *
 * An omitted machine uses the local daemon. Pass the persisted machine ID
 * when resuming or stopping a remote session, even if its live state is gone.
 */
export class DelegationCore implements ChildRunnerAdapter {
  private readonly adapter = getTuiDaemonAdapter();

  private readonly target: Computer | string | undefined;

  private readonly session: DelegationSession<DaemonSessionController>;

  private readonly connectionLifetime: 'retained' | 'dispatch';

  private dispatchRelease: (() => void) | undefined;

  constructor(
    target?: Computer | string,
    options: { connectionLifetime?: 'retained' | 'dispatch' } = {}
  ) {
    this.target = target;
    this.connectionLifetime = options.connectionLifetime ?? 'retained';
    if (this.connectionLifetime === 'dispatch' && !target) {
      throw new MetaError('Dispatch delegation requires a remote machine');
    }
    this.session = new DelegationSession({
      // Retained connections share the service's notification routing. Dispatch
      // connections are isolated and must use external completion signals.
      connect: async () => {
        if (!this.target) {
          throw new MetaError('Remote delegation requires a machine');
        }
        const service = getRemoteComputerDaemonService();
        if (this.connectionLifetime === 'dispatch') {
          const { controller, release } = await service.openDispatchConnection(
            this.target
          );
          this.dispatchRelease = release;
          return controller;
        }
        return typeof this.target === 'object'
          ? await service.getControllerForComputer(this.target)
          : await service.getControllerForMachineId(this.target);
      },
      ...(this.connectionLifetime === 'dispatch' && {
        release: () => {
          this.dispatchRelease?.();
          this.dispatchRelease = undefined;
        },
      }),
    });
  }

  private get machineId(): string | undefined {
    return typeof this.target === 'string' ? this.target : this.target?.id;
  }

  /** Pid of the local daemon hosting this target's sessions; none for remote. */
  getHostingDaemonPid(): number | undefined {
    return this.target ? undefined : this.adapter.getHostingDaemonPid();
  }

  /** Connect without creating or loading a session. */
  async connect(): Promise<void> {
    if (!this.target) {
      await this.adapter.ensureConnectedAndGetController();
      return;
    }
    await this.session.connect();
  }

  /** Releases a dispatch transport without stopping its daemon session. */
  async disconnect(): Promise<void> {
    await this.session.disconnect();
  }

  private async getRemoteController(): Promise<DaemonSessionController> {
    return await this.session.connect();
  }

  async initializeSession(
    params: Parameters<typeof this.adapter.initializeSession>[0]
  ): Promise<string> {
    if (!this.target) return await this.adapter.initializeSession(params);
    try {
      return await this.session.run((controller) =>
        this.initializeOnController(params, controller)
      );
    } catch (error) {
      if (this.connectionLifetime === 'dispatch') await this.disconnect();
      throw error;
    }
  }

  private async initializeOnController(
    params: Parameters<typeof this.adapter.initializeSession>[0],
    controller: DaemonSessionController
  ): Promise<string> {
    const token = await getAuthTokenOrThrow(getRuntimeAuthConfig());
    const sessionId = params.sessionId ?? generateUUID();
    const state = controller.getSessionStateManager();
    const machineId = this.machineId;
    if (!machineId) {
      throw new MetaError('Remote delegation requires a machine');
    }
    if (params.structuredOutputFormat) {
      assertValidStructuredOutputFormat(params.structuredOutputFormat);
    }
    state.markSessionLoading(sessionId, machineId);
    try {
      const result = await controller.initializeSession({
        ...params,
        token,
        machineId,
        sessionId,
      });
      return result.sessionId;
    } catch (error) {
      state.removeSession(sessionId);
      throw error;
    }
  }

  async loadSession(
    params: Parameters<DaemonSessionController['loadSession']>[0]
  ): ReturnType<DaemonSessionController['loadSession']> {
    if (params.structuredOutputFormat) {
      assertValidStructuredOutputFormat(params.structuredOutputFormat);
    }
    if (!this.target) return await this.adapter.loadSession(params);
    try {
      return await this.session.run((controller) =>
        controller.loadSession(params)
      );
    } catch (error) {
      if (this.connectionLifetime === 'dispatch') await this.disconnect();
      throw error;
    }
  }

  async addUserMessage(
    params: Parameters<typeof this.adapter.addUserMessage>[0]
  ): Promise<void> {
    if (!this.target) {
      await this.adapter.addUserMessage(params);
      return;
    }
    try {
      await this.session.run((controller) =>
        this.sendOnController(params, controller)
      );
    } finally {
      if (this.connectionLifetime === 'dispatch') {
        await this.session.disconnect();
      }
    }
  }

  private async sendOnController(
    params: Parameters<typeof this.adapter.addUserMessage>[0],
    controller: DaemonSessionController
  ): Promise<void> {
    const {
      sessionId,
      imagePaths,
      images: attachments,
      requestId,
      ...message
    } = params;
    const images = params.content?.length
      ? undefined
      : [
          ...(convertAttachmentsToBase64Images(attachments) ?? []),
          ...((await loadImagePathsAsBase64Images(imagePaths)) ?? []),
        ];
    const remoteMessage = {
      ...message,
      ...(images?.length && { images }),
    };
    if (requestId) {
      await controller.addUserMessage(sessionId, remoteMessage, requestId);
    } else {
      await controller.addUserMessage(sessionId, remoteMessage);
    }
  }

  async updateSessionSettings(
    params: Parameters<typeof this.adapter.updateSessionSettings>[0]
  ): Promise<void> {
    if (!this.target) {
      await this.adapter.updateSessionSettings(params);
      return;
    }
    await this.session.run(async (controller) => {
      const { sessionId, ...settings } = params;
      await controller.updateSessionSettings(sessionId, settings);
    });
  }

  async interruptSession(
    sessionId: string,
    options?: { waitForCompletion?: boolean }
  ): Promise<void> {
    if (!this.target) {
      if (options?.waitForCompletion === false) {
        const controller = await this.adapter.ensureConnectedAndGetController();
        await controller.interruptSession(sessionId);
        return;
      }
      await this.adapter.interruptSession(sessionId);
      return;
    }
    await this.session.run(async (controller) => {
      if (
        this.connectionLifetime === 'dispatch' ||
        options?.waitForCompletion === false
      ) {
        await controller.interruptSession(sessionId);
      } else {
        await this.adapter.interruptSession(sessionId, this.machineId);
      }
    });
  }

  /**
   * Runs `call` against the target machine's daemon, connected as the other
   * calls here are, for the session requests this class has no method for.
   */
  async withController<T>(
    call: (controller: DaemonSessionController) => Promise<T>
  ): Promise<T> {
    if (!this.target) {
      return await call(await this.adapter.ensureConnectedAndGetController());
    }
    return await this.session.run(call);
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.target) {
      await this.adapter.closeSession(sessionId);
      return;
    }
    await this.session.run(async (controller) => {
      if (this.connectionLifetime === 'dispatch') {
        await controller.closeSession(sessionId);
      } else {
        await this.adapter.closeSession(sessionId, this.machineId);
      }
    });
  }

  async listOpenedSessionIds(): Promise<string[]> {
    if (this.target) {
      if (this.connectionLifetime === 'dispatch') {
        return await this.session.run(async (controller) => {
          const sessions = await controller.listOpenedSessions();
          return sessions.map((session) => session.sessionId);
        });
      }
      await this.getRemoteController();
      return await this.adapter.listOpenedSessionIds(this.machineId);
    }
    return await this.adapter.listOpenedSessionIds();
  }

  getSessionStateManager(): ReturnType<
    ChildRunnerAdapter['getSessionStateManager']
  > {
    return this.adapter.getSessionStateManager();
  }

  subscribeToSessionNotifications(
    ...params: Parameters<ChildRunnerAdapter['subscribeToSessionNotifications']>
  ): () => void {
    return this.adapter.subscribeToSessionNotifications(...params);
  }
}
