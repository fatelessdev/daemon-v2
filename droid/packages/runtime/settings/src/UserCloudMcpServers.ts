import { isDeepStrictEqual } from 'node:util';

import {
  UserMcpServerListResponseSchema,
  UserMcpServerState,
} from '@factory/common/api/mcp-servers/user';
import { logWarn } from '@factory/logging';
import { isPremOutageHttpStatus } from '@factory/utils/api';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import type {
  UserCloudMcpServersAnswer,
  UserCloudMcpServersSource,
} from './types';
import type { UserMcpServerListEntry } from '@factory/common/api/mcp-servers/user';
import type { McpServerConfig } from '@factory/common/settings';

/** Bounds one list request, so a stalled Prem cannot hold a refresh open. */
const USER_CLOUD_MCP_SERVERS_REQUEST_TIMEOUT_MS = 10_000;

interface HeldUserCloudMcpServers {
  principal: string;
  servers: Readonly<Record<string, McpServerConfig>>;
}

function toMcpServerConfig({
  server,
}: UserMcpServerListEntry): McpServerConfig | undefined {
  // A transport a newer Prem added has no config this version can run.
  if (server.type !== 'http' && server.type !== 'sse') return undefined;
  return { type: server.type, url: server.url, disabled: false };
}

function toServers(
  entries: readonly UserMcpServerListEntry[]
): Record<string, McpServerConfig> {
  const servers = Object.create(null) as Record<string, McpServerConfig>;
  for (const entry of entries) {
    if (entry.state !== UserMcpServerState.Active) continue;
    const config = toMcpServerConfig(entry);
    if (config && !Object.hasOwn(servers, entry.name)) {
      servers[entry.name] = config;
    }
  }
  return servers;
}

/**
 * What the process holds after `answer`, given what it held before. A list
 * replaces the servers; a refusal (403, 404 from a Prem without the route,
 * any other status) or no signed-in member drops them; an outage, no
 * response or an unreadable body keeps the last list, but only for the
 * principal it was read for.
 */
function heldAfter(
  answer: UserCloudMcpServersAnswer,
  held: HeldUserCloudMcpServers | undefined
): HeldUserCloudMcpServers | undefined {
  if (answer.principal === null) return undefined;
  const kept = held?.principal === answer.principal ? held : undefined;
  const { response } = answer;
  if (!response) return kept;
  if (response.status >= 200 && response.status < 300) {
    const parsed = UserMcpServerListResponseSchema.safeParse(response.body);
    if (!parsed.success) {
      logWarn('[Settings] Unreadable user servers (cloud) list', {
        reason: 'invalid_response',
      });
      return kept;
    }
    return {
      principal: answer.principal,
      servers: toServers(parsed.data.servers),
    };
  }
  return isPremOutageHttpStatus(response.status) ? kept : undefined;
}

const NO_SERVERS: Readonly<Record<string, McpServerConfig>> = Object.freeze(
  Object.create(null) as Record<string, McpServerConfig>
);

/**
 * The member's user servers (cloud), held in memory only and never written
 * to disk. One store serves every settings manager of the process, so the
 * list is asked once per process, not once per session.
 *
 * At most one request is out at a time. A refresh asked for while one is
 * out runs once more after it, so a change the caller knows about (an
 * organization reload) is never answered by a request that predates it, and
 * any number of such asks costs one extra request. `retire` aborts the
 * request out and discards its answer, so a slow answer for an ended
 * principal never lands.
 */
export class UserCloudMcpServersStore {
  private source: UserCloudMcpServersSource | null = null;

  private held: HeldUserCloudMcpServers | undefined;

  /** Advanced by `retire`; an answer applies only under the one it began in. */
  private generation = 0;

  /** Whether a request has answered since the last `retire`. */
  private answered = false;

  private inflight: Promise<void> | undefined;

  /** Settles `ensure` callers at the first answer, not at a queued rerun. */
  private firstAnswer: PromiseWithResolvers<void> | undefined;

  private controller: AbortController | undefined;

  private rerun = false;

  private readonly listeners = new Set<() => void>();

  /**
   * Install the source. Reaching Prem needs the host's routing and
   * credentials, which this package cannot resolve itself.
   */
  setSource(source: UserCloudMcpServersSource | null): void {
    this.source = source;
  }

  hasSource(): boolean {
    return this.source !== null;
  }

  get servers(): Readonly<Record<string, McpServerConfig>> {
    return this.held?.servers ?? NO_SERVERS;
  }

  /** `listener` runs whenever `servers` changes. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Drops the servers of a principal that ended, and every answer to a
   * request made for it. Notifies only when servers were held.
   */
  retire(): void {
    this.generation += 1;
    this.answered = false;
    this.controller?.abort();
    this.apply(undefined);
  }

  /** Asks the source unless an answer since the last `retire` or a request is out. */
  ensure(): Promise<void> {
    if (this.answered || !this.source) return Promise.resolve();
    this.firstAnswer ??= Promise.withResolvers<void>();
    const { promise } = this.firstAnswer;
    if (!this.inflight) void this.refresh();
    return promise;
  }

  /** Asks the source again. Never rejects. */
  refresh(): Promise<void> {
    if (!this.source) return Promise.resolve();
    if (this.inflight) {
      this.rerun = true;
      return this.inflight;
    }
    const run = (async () => {
      try {
        do {
          this.rerun = false;
          await this.requestOnce();
        } while (this.rerun);
      } finally {
        this.inflight = undefined;
        this.settleFirstAnswer();
      }
    })();
    this.inflight = run;
    return run;
  }

  private async requestOnce(): Promise<void> {
    const source = this.source;
    if (!source) return;
    const generation = this.generation;
    const controller = new AbortController();
    this.controller = controller;
    let answer: UserCloudMcpServersAnswer | undefined;
    try {
      answer = await source(
        AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(USER_CLOUD_MCP_SERVERS_REQUEST_TIMEOUT_MS),
        ])
      );
    } catch (error) {
      logWarn('[Settings] User servers (cloud) refresh got no answer', {
        reason: getErrorKind(error),
      });
    } finally {
      if (this.controller === controller) this.controller = undefined;
    }
    if (generation !== this.generation) {
      // The principal it was asked for ended; ask for the current one.
      this.rerun = true;
      return;
    }
    this.answered = true;
    if (answer) this.apply(heldAfter(answer, this.held));
    this.settleFirstAnswer();
  }

  private settleFirstAnswer(): void {
    this.firstAnswer?.resolve();
    this.firstAnswer = undefined;
  }

  private apply(next: HeldUserCloudMcpServers | undefined): void {
    const before = this.servers;
    this.held = next;
    if (isDeepStrictEqual(before, this.servers)) return;
    for (const listener of [...this.listeners]) listener();
  }
}

/** The process-wide store every settings manager reads. */
export const userCloudMcpServers = new UserCloudMcpServersStore();

/**
 * Install the process-wide source of the member's user servers (cloud).
 * Reaching Prem needs the host's routing and credentials, which this package
 * cannot resolve itself.
 */
export function setUserCloudMcpServersSource(
  source: UserCloudMcpServersSource
): void {
  userCloudMcpServers.setSource(source);
}
