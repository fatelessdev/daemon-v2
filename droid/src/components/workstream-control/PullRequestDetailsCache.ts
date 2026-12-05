import { logWarn } from '@factory/logging';
import { assertNever } from '@factory/utils/errors';

import { fetchAuthenticatedBackend } from '@/api/fetchBackend';
import {
  getPullRequestChangedFiles,
  getPullRequestChecks,
  getPullRequestReviewers,
} from '@/api/pullRequests';
import type {
  PullRequestApiFetch,
  PullRequestChangedFilesRead,
  PullRequestChecksRead,
  PullRequestReadUnavailable,
  PullRequestReviewersRead,
} from '@/api/types';
import {
  WorkstreamPullRequestReadGroup,
  WorkstreamPullRequestReadKind,
} from '@/components/workstream-control/enums';
import type {
  WorkstreamPullRequestDetails,
  WorkstreamPullRequestRead,
} from '@/components/workstream-control/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { PULL_REQUEST_STATUS_POLL_INTERVAL_MS } from '@/services/droids-view/constants';
import { scopedToOwner } from '@/services/droids-view/droidState';
import { createChangeSignal } from '@/utils/changeSignal';

/** What one section's last read answered, and the version of the pull request it read. */
interface SectionState<T> {
  read: WorkstreamPullRequestRead<T>;
  /** The version the read answered; undefined until one did. */
  version: string | undefined;
}

interface Entry {
  checks: SectionState<PullRequestChecksRead>;
  reviewers: SectionState<PullRequestReviewersRead>;
  files: SectionState<PullRequestChangedFilesRead>;
}

/** What a section's read answers: the provider's read, or that it could not read. */
type PullRequestRead = { status: 'ok' } | PullRequestReadUnavailable;

/** How one section of an entry is read, and where its state is kept. */
interface Section<T> {
  load: (options: {
    fetch: PullRequestApiFetch;
    url: string;
    signal?: AbortSignal;
    refresh?: boolean;
  }) => Promise<T>;
  get: (entry: Entry) => SectionState<T>;
  set: (entry: Entry, state: SectionState<T>) => Entry;
}

const CHECKS: Section<PullRequestChecksRead> = {
  load: getPullRequestChecks,
  get: (entry) => entry.checks,
  set: (entry, checks) => ({ ...entry, checks }),
};

const REVIEWERS: Section<PullRequestReviewersRead> = {
  load: getPullRequestReviewers,
  get: (entry) => entry.reviewers,
  set: (entry, reviewers) => ({ ...entry, reviewers }),
};

const FILES: Section<PullRequestChangedFilesRead> = {
  load: getPullRequestChangedFiles,
  get: (entry) => entry.files,
  set: (entry, files) => ({ ...entry, files }),
};

const LOADING = { kind: WorkstreamPullRequestReadKind.Loading } as const;

/**
 * The PRs tab's checks, reviews and changed files of each pull request it
 * showed, kept while the TUI runs so going back to one shows it at once. A
 * request reads its group's sections whose last read answered another
 * version: the checks and reviews follow everything the list's read says
 * changed, the files only the head commit. Every read goes past the
 * backend's cache, which can hold an answer older than the list's read
 * even of the same head. A section keeps what it last read while it
 * reads again. A read that fails, or answers that the provider
 * could not read, reads again as long after as the list's status polls,
 * while the request holds, or on the next request.
 */
export class PullRequestDetailsCache {
  private readonly entries = new Map<string, Entry>();

  private snapshot: ReadonlyMap<string, WorkstreamPullRequestDetails> =
    new Map();

  private readonly changes = createChangeSignal('PullRequestDetailsCache');

  private disposed = false;

  readonly subscribe = this.changes.subscribe;

  readonly getSnapshot = (): ReadonlyMap<
    string,
    WorkstreamPullRequestDetails
  > => this.snapshot;

  /**
   * Reads what is not known yet of `group` of the pull request at `url`
   * as of `version`. The returned release aborts the reads still under
   * way and the retries still to come.
   */
  request({
    url,
    group,
    version,
  }: {
    url: string;
    group: WorkstreamPullRequestReadGroup;
    version: string;
  }): () => void {
    const controller = new AbortController();
    const { signal } = controller;
    switch (group) {
      case WorkstreamPullRequestReadGroup.Activity:
        this.readIfStale(url, CHECKS, version, signal);
        this.readIfStale(url, REVIEWERS, version, signal);
        break;
      case WorkstreamPullRequestReadGroup.Files:
        this.readIfStale(url, FILES, version, signal);
        break;
      default:
        assertNever(group);
    }
    return () => controller.abort();
  }

  dispose(): void {
    this.disposed = true;
    this.entries.clear();
    this.changes.clear();
  }

  private getEntry(url: string): Entry {
    let entry = this.entries.get(url);
    if (!entry) {
      entry = {
        checks: { read: LOADING, version: undefined },
        reviewers: { read: LOADING, version: undefined },
        files: { read: LOADING, version: undefined },
      };
      this.entries.set(url, entry);
    }
    return entry;
  }

  private readIfStale<T extends PullRequestRead>(
    url: string,
    section: Section<T>,
    version: string,
    signal: AbortSignal
  ): void {
    if (signal.aborted || this.disposed) return;
    const state = section.get(this.getEntry(url));
    if (
      state.version === version &&
      state.read.kind === WorkstreamPullRequestReadKind.Read
    ) {
      return;
    }
    void this.read(url, section, version, signal);
  }

  private async read<T extends PullRequestRead>(
    url: string,
    section: Section<T>,
    version: string,
    signal: AbortSignal
  ): Promise<void> {
    try {
      const value = await section.load({
        fetch: fetchAuthenticatedBackend,
        url,
        signal,
        refresh: true,
      });
      if (signal.aborted || this.disposed) return;
      const available = value.status === 'ok';
      this.update(
        url,
        section.set(this.getEntry(url), {
          read: { kind: WorkstreamPullRequestReadKind.Read, value },
          // An answer that it could not read, such as before the provider
          // is connected, is read again rather than kept for this version.
          version: available ? version : undefined,
        })
      );
      if (!available) this.readAgainLater(url, section, version, signal);
    } catch (error) {
      if (signal.aborted || this.disposed) return;
      logWarn('[WorkstreamControl] Could not read pull request details', {
        cause: error,
      });
      const entry = this.getEntry(url);
      if (
        section.get(entry).read.kind === WorkstreamPullRequestReadKind.Loading
      ) {
        this.update(
          url,
          section.set(entry, {
            read: { kind: WorkstreamPullRequestReadKind.Failed },
            version: undefined,
          })
        );
      }
      this.readAgainLater(url, section, version, signal);
    }
  }

  /** Reads the section again as long after as the list's status polls, unless `signal` aborts first. */
  private readAgainLater<T extends PullRequestRead>(
    url: string,
    section: Section<T>,
    version: string,
    signal: AbortSignal
  ): void {
    let retry: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => clearTimeout(retry);
    retry = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      this.readIfStale(url, section, version, signal);
    }, PULL_REQUEST_STATUS_POLL_INTERVAL_MS);
    signal.addEventListener('abort', cancel, { once: true });
  }

  private update(url: string, entry: Entry): void {
    this.entries.set(url, entry);
    this.snapshot = new Map(this.snapshot).set(url, {
      checks: entry.checks.read,
      reviewers: entry.reviewers.read,
      files: entry.files.read,
    });
    this.changes.notify();
  }
}

/** The daemon adapter's cache, so another sign-in starts afresh. */
export const getPullRequestDetailsCache = scopedToOwner(
  () => getTuiDaemonAdapter(),
  () => new PullRequestDetailsCache()
);
