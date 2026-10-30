import { createHash } from 'node:crypto';

import {
  CODE_CHANNEL_DIFF_MAX_BYTES,
  REMOTE_DELEGATION_EVENT_MAX_BYTES,
  RemoteDelegationEventKind,
  type CodeChannelDiffConfig,
  type RemoteDelegationDiffEvent,
  type RemoteDelegationEventResponse,
  type RemoteDelegationLifecycleTagMetadata,
} from '@factory/common/api/remote-delegations';
import { buildGitBranchSnapshot } from '@factory/daemon-core';
import { logWarn } from '@factory/logging';
import { tryScrubSecrets } from '@factory/utils/secretScrubber';

/** One session/selection owns one snapshot, one pending bit, and one timer. */
export class CodeChannelDiffRefresh {
  private readonly abort = new AbortController();

  private timer: ReturnType<typeof setTimeout> | undefined;

  private inFlight: Promise<void> | undefined;

  private pending = false;

  private nextRefreshAt = 0;

  private deliveredHash: string | undefined;

  private failures = 0;

  private finishing = false;

  constructor(
    private readonly params: {
      sessionId: string;
      tag: RemoteDelegationLifecycleTagMetadata;
      config: CodeChannelDiffConfig;
      deliver: (
        event: RemoteDelegationDiffEvent,
        signal: AbortSignal
      ) => Promise<RemoteDelegationEventResponse['diffDelivery']>;
    }
  ) {
    this.request();
  }

  request(): void {
    if (this.abort.signal.aborted) return;
    this.pending = true;
    if (this.finishing || this.inFlight || this.timer) return;
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        void this.start();
      },
      Math.max(100, this.nextRefreshAt - Date.now())
    );
    this.timer.unref?.();
  }

  private async start(): Promise<void> {
    if (this.abort.signal.aborted || this.inFlight) return;
    this.pending = false;
    this.nextRefreshAt = Date.now() + 5_000;
    this.inFlight = this.publish();
    try {
      await this.inFlight;
    } finally {
      this.inFlight = undefined;
      if (this.pending) this.request();
    }
  }

  private async publish(): Promise<void> {
    try {
      const { config, sessionId, tag } = this.params;
      let snapshot: RemoteDelegationDiffEvent['snapshot'] =
        config.repositoryPath
          ? await buildGitBranchSnapshot({
              cwd: config.repositoryPath,
              baseBranch: config.baseBranch,
              maxBytes: CODE_CHANNEL_DIFF_MAX_BYTES,
              signal: this.abort.signal,
            })
          : { status: 'empty' };
      if (this.abort.signal.aborted) return;
      // Screen the entire publication, including removed lines and hunk context.
      if (snapshot.status === 'ready') {
        const screened = tryScrubSecrets(snapshot.content);
        if (!screened.success || screened.value !== snapshot.content)
          snapshot = { status: 'blocked' };
      }
      const event: RemoteDelegationDiffEvent = {
        kind: RemoteDelegationEventKind.CodeChannelDiff,
        configurationId: config.configurationId,
        channelId: config.channelId,
        repository: config.repository,
        snapshot,
      };
      if (
        Buffer.byteLength(JSON.stringify({ sessionId, ...tag, event })) >
        REMOTE_DELEGATION_EVENT_MAX_BYTES - 1024
      ) {
        event.snapshot = { status: 'incomplete' };
      }
      const hash = createHash('sha256')
        .update(JSON.stringify(event))
        .digest('hex');
      if (hash === this.deliveredHash) return;
      const result = await this.params.deliver(event, this.abort.signal);
      if (this.abort.signal.aborted) return;
      if (result?.delivered) {
        this.deliveredHash = hash;
        this.failures = 0;
      } else {
        this.failures++;
        this.nextRefreshAt =
          Date.now() +
          Math.max(
            result?.retryAfterMs ?? 0,
            Math.min(30_000, 5_000 * 2 ** Math.min(this.failures, 3))
          );
        // Retry the latest state, never retain a queue of failed patches.
        if (this.failures <= 2) this.pending = true;
      }
    } catch (error) {
      logWarn('[CodeChannelDiff] Refresh failed', {
        sessionId: this.params.sessionId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /** Reconcile a completed turn without discarding the session's delivery hash. */
  async finish(): Promise<void> {
    this.finishing = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = false;
    await this.inFlight;
    if (!this.abort.signal.aborted) {
      // A rate-limit deadline still applies to the final reconciliation.
      if (this.failures && this.nextRefreshAt > Date.now()) {
        const wait = this.nextRefreshAt - Date.now();
        if (wait > 30_000) {
          this.finishing = false;
          return;
        }
        await new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout>;
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          timer = setTimeout(() => {
            this.abort.signal.removeEventListener('abort', onAbort);
            resolve();
          }, wait);
          this.abort.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      await this.start();
    }
    this.finishing = false;
    if (this.pending) this.request();
  }

  dispose(): void {
    this.abort.abort();
    this.pending = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
