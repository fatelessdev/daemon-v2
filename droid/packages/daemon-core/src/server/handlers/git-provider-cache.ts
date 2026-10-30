import { logWarn } from '@factory/logging';
import {
  getKnownHostProvider,
  getRemoteHost,
  parsePullRequestRemote,
  probeRemoteProvider,
} from '@factory/utils/git';

import { BoundedExpiringMap } from './expiring-map';

import type { ProcessRunner } from './types';
import type { GitProvider, PullRequestRemote } from '@factory/utils/git';

const PROBE = {
  /** The CLI validates its token against the host, so it can hang. */
  timeoutMs: 5 * 1000,
  /** Only the exit code is read; the output is drained, not parsed. */
  maxOutputBytes: 4 * 1024,
  /**
   * Positives never expire, so this only has to bound the hosts a session can
   * ask about: a typo or a hostile remote URL, not real configuration.
   */
  maxCacheEntries: 50,
  /**
   * An unresolved host usually means the CLI is not logged in to it yet, so
   * this is short enough that logging in takes effect without a restart.
   * A host that did resolve keeps its answer for the daemon's lifetime, since
   * which provider serves a host is not something that changes under it.
   */
  unresolvedTtlMs: 60 * 1000,
} as const;

/** The remote's host, when it is one no allowlist can speak for. */
function getUnknownHost(remoteUrl: string | null): string | null {
  const host = getRemoteHost(remoteUrl);
  return host && !getKnownHostProvider(host) ? host : null;
}

/**
 * Which provider serves each remote host, for the hosts whose name does not
 * already say so. Enterprise and self-hosted installs are served from
 * arbitrary hostnames, and the only thing on the machine that knows which
 * provider is behind one is the provider CLI the user configured for it.
 *
 * The answer is a property of that CLI configuration rather than of any one
 * repository, so it is cached per host and shared across sessions.
 */
export class GitProviderCache {
  private readonly entries = new BoundedExpiringMap<GitProvider | null>(
    PROBE.maxCacheEntries
  );

  private readonly inFlight = new Map<string, Promise<GitProvider | null>>();

  private readonly runProcess: ProcessRunner;

  constructor(runProcess: ProcessRunner) {
    this.runProcess = runProcess;
  }

  /**
   * The parsed remote, probing the provider CLIs when the host alone does not
   * identify the provider. Callers that must not spawn use `read` instead.
   */
  async resolve({
    cwd,
    remoteUrl,
    resolveEnvironment,
  }: {
    cwd: string;
    remoteUrl: string | null;
    resolveEnvironment?: () => Promise<Record<string, string>>;
  }): Promise<PullRequestRemote | null> {
    const known = parsePullRequestRemote(remoteUrl);
    if (known) return known;

    const host = getUnknownHost(remoteUrl);
    if (!host) return null;

    const provider = await this.resolveProvider({
      cwd,
      host,
      resolveEnvironment,
    });
    return provider ? parsePullRequestRemote(remoteUrl, provider) : null;
  }

  /**
   * The parsed remote from what is already known, without running anything.
   * The diff path reports the provider but must stay local, so an enterprise
   * host is reported only once a lookup has established which provider it is.
   */
  read(remoteUrl: string | null): PullRequestRemote | null {
    const known = parsePullRequestRemote(remoteUrl);
    if (known) return known;

    const host = getUnknownHost(remoteUrl);
    const provider = host ? this.readProvider(host) : null;
    return provider ? parsePullRequestRemote(remoteUrl, provider) : null;
  }

  /**
   * Whether `resolve` would run a provider CLI: the host is one no allowlist
   * names, no answer for it stands, and no probe of it is running to join.
   */
  willProbe(remoteUrl: string | null): boolean {
    if (parsePullRequestRemote(remoteUrl)) return false;
    const host = getUnknownHost(remoteUrl);
    return (
      host !== null &&
      this.entries.get(host) === undefined &&
      !this.inFlight.has(host)
    );
  }

  private readProvider(host: string): GitProvider | null {
    return this.entries.get(host) ?? null;
  }

  private async resolveProvider({
    cwd,
    host,
    resolveEnvironment,
  }: {
    cwd: string;
    host: string;
    resolveEnvironment?: () => Promise<Record<string, string>>;
  }): Promise<GitProvider | null> {
    // `undefined` is a host that has not been asked about; `null` is one both
    // CLIs declined recently, which stands until its entry expires.
    const cached = this.entries.get(host);
    if (cached !== undefined) return cached;

    const running = this.inFlight.get(host);
    if (running) return await running;

    const promise = probeRemoteProvider({
      host,
      runProbe: async (command) => {
        try {
          const env = await resolveEnvironment?.();
          const ghHost = env?.GH_HOST;
          const selectedUrl =
            ghHost && URL.canParse(`https://${ghHost}`)
              ? new URL(`https://${ghHost}`)
              : undefined;
          // gh's explicit --hostname overrides GH_HOST. Keep the accepted
          // endpoint's port, but never redirect discovery to another host.
          const probeCommand =
            command[0] === 'gh' &&
            selectedUrl?.hostname === host &&
            selectedUrl.host === ghHost?.toLowerCase()
              ? [...command.slice(0, -1), `--hostname=${selectedUrl.host}`]
              : command;
          const result = await this.runProcess(probeCommand, cwd, {
            maxStdoutSize: PROBE.maxOutputBytes,
            timeoutMs: PROBE.timeoutMs,
            ...(env ? { env } : {}),
          });
          return result.exitCode === 0;
        } catch (error) {
          // A CLI that is not installed fails to spawn, which is an answer:
          // it does not serve this host.
          logWarn('[Daemon] Provider probe could not run', {
            cause: error instanceof Error ? error : new Error(String(error)),
          });
          return false;
        }
      },
    }).finally(() => {
      this.inFlight.delete(host);
    });

    this.inFlight.set(host, promise);

    const provider = await promise;
    if (provider) {
      // Written with no expiry at all: see `PROBE.unresolvedTtlMs`.
      this.entries.set(host, provider);
    } else {
      this.entries.set(host, null, Date.now() + PROBE.unresolvedTtlMs);
    }

    return provider;
  }
}
