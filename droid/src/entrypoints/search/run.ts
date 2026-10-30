import chalk from 'chalk';

import {
  SessionSearchDocKind,
  type DaemonSearchSessionsRequestParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { resolveActiveOrgVisibility } from '@factory/runtime/auth';
import {
  closeSessionIndex,
  configureSessionIndexHost,
  isSessionIndexSearchEnabled,
} from '@factory/runtime/session-index';
import { runDroidSearch } from '@factory/runtime/session-search';
import { isAbortError } from '@factory/utils/function';
import {
  planSessionSearchRegex,
  type FederatedSessionSearchResult,
} from '@factory/utils/session-search';

import { resolveRipgrepPath } from '@/entrypoints/session-index-refresh/command';
import { getRuntimeAuthConfig } from '@/environment';
import { getI18n } from '@/i18n';
import { formatDroidSearchResultsHuman } from '@/search/sessionSearch';
import { getSettingsService } from '@/services/SettingsService';
import { embeddedSqliteLibraryPath } from '@/utils/sqliteEmbedded';

const parseKind = (
  value: string
): DaemonSearchSessionsRequestParams['kind'] => {
  if (value === 'all') return 'all';
  const kind = Object.values(SessionSearchDocKind).find(
    (candidate) => candidate === value
  );
  if (kind === undefined) {
    throw new MetaError('Invalid --kind value', { value: { kind: value } });
  }
  return kind;
};

interface SearchCommandOptions {
  kind: string;
  limitSessions: number;
  limitHits: number;
  contextChars: number;
  json?: boolean;
  reindex?: boolean;
  includeArchived?: boolean;
  excludeChildren?: boolean;
  includeHidden?: boolean;
}

/**
 * This device's index and, where the cloud may be asked, the cloud, merged.
 */
async function searchEverywhere(
  query: string,
  opts: SearchCommandOptions
): Promise<FederatedSessionSearchResult> {
  configureSessionIndexHost({
    sqliteLibrary: embeddedSqliteLibraryPath,
    startupSettled: Promise.resolve(),
    // A one-shot search reads what is indexed and scans what is not; the
    // next long-lived process rebuilds.
    requestRebuild: () => {},
    resolveRipgrepPath,
  });
  const interrupted = new AbortController();
  const abort = () => interrupted.abort();
  const { signal } = interrupted;
  try {
    const visibility = await resolveActiveOrgVisibility(getRuntimeAuthConfig());
    const params = {
      query,
      kind: parseKind(opts.kind),
      limitSessions: opts.limitSessions,
      limitHitsPerSession: opts.limitHits,
      contextChars: opts.contextChars,
      includeArchived: Boolean(opts.includeArchived),
      includeChildren: !opts.excludeChildren,
    };
    await getSettingsService().initialize();
    // A one-shot search admits the cloud only under authoritative org policy;
    // a degraded join leaves it provisional, so this device alone is searched.
    await getSettingsService().waitForOrgSettingsApplied();
    // Ctrl-C ends the process normally until the search itself can be cancelled.
    process.once('SIGINT', abort);
    const { searchSessionsEverywhere } =
      await import('@/services/SessionSearchService');
    const { result } = await searchSessionsEverywhere({
      visibility,
      params,
      signal,
      includeTotals: true,
      mode: 'regex',
      match: 'regex',
      refresh: Boolean(opts.reindex),
      includeHidden: Boolean(opts.includeHidden),
      maxLimit: Number.POSITIVE_INFINITY,
      deadline: false,
    });
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    process.removeListener('SIGINT', abort);
    closeSessionIndex();
  }
}

export async function run(
  query: string,
  opts: SearchCommandOptions
): Promise<void> {
  try {
    const enabled = isSessionIndexSearchEnabled();
    if (
      !enabled &&
      (opts.includeArchived || opts.excludeChildren || opts.includeHidden)
    )
      throw new MetaError(
        '--include-archived, --exclude-children and --include-hidden need the session index, which is off'
      );
    const planned = enabled ? planSessionSearchRegex(query) : undefined;
    if (planned && !planned.ok)
      throw new MetaError('Search query rejected', {
        source: 'session-search-query',
      });
    const result = enabled
      ? await searchEverywhere(query, opts)
      : await runDroidSearch(query, {
          kind: parseKind(opts.kind),
          limitSessions: opts.limitSessions,
          limitHitsPerSession: opts.limitHits,
          contextChars: opts.contextChars,
          json: Boolean(opts.json),
          reindex: Boolean(opts.reindex),
          resolveOrgVisibility: () =>
            resolveActiveOrgVisibility(getRuntimeAuthConfig()),
        });

    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }

    process.stdout.write(
      `${formatDroidSearchResultsHuman(result, { legacy: !enabled })}\n`
    );
  } catch (error) {
    if (
      error instanceof MetaError &&
      error.metadata?.source === 'session-search-query'
    ) {
      process.stderr.write(
        `${getI18n().t('common:sessionSearch.queryRejected')}\n`
      );
      process.exitCode = 1;
      return;
    }
    if (isAbortError(error)) {
      process.exitCode = 130;
      return;
    }
    logException(error, 'search command failed');
    process.stderr.write(
      `${chalk.red(getI18n().t('commands:search.searchFailed'))} ${String(error)}\n`
    );
    process.exitCode = 1;
  }
}
