import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import { AgentReadinessReportListResponseSchema } from '@factory/common/api/agent-readiness';
import { SessionPrivacyLevel } from '@factory/common/session';
import { readableListSchema } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  normalizeRepoUrl,
  sanitizeGitRemoteUrl,
} from '@factory/utils/agentReadiness';
import { getErrorCode } from '@factory/utils/errors';

import {
  LocalAgentReadinessReportSchema,
  LocalAgentReadinessReportWriteSchema,
} from './schemas';

import type {
  FetchPreviousReadinessReportOptions,
  FetchPreviousReadinessReportResult,
} from './types';
import type { FactoryAgentReadinessReport } from '@factory/common/agentReadiness';

const LOCAL_READINESS_REPORT_RELATIVE_PATH = join(
  '.factory',
  'readiness-report.json'
);

/**
 * Return the repository-local path used for Agent Readiness report fallback.
 */
export function getLocalReadinessReportPath(repoRoot: string): string {
  return join(repoRoot, LOCAL_READINESS_REPORT_RELATIVE_PATH);
}

interface LocalReadinessReportWritePaths {
  reportPath: string;
  temporaryPath: string;
}

/**
 * Create the exact final and temporary paths used by an atomic local report
 * write. Callers can authorize both paths before persistence begins.
 */
export function createLocalReadinessReportWritePaths(
  repoRoot: string
): LocalReadinessReportWritePaths {
  const reportPath = getLocalReadinessReportPath(repoRoot);
  return {
    reportPath,
    temporaryPath: `${reportPath}.${randomUUID()}.tmp`,
  };
}

/**
 * Atomically persist an Agent Readiness report to the repository-local
 * fallback file.
 */
export async function persistLocalReadinessReport(
  paths: LocalReadinessReportWritePaths,
  report: z.output<typeof LocalAgentReadinessReportWriteSchema>
): Promise<void> {
  const parsedReport = LocalAgentReadinessReportWriteSchema.parse(report);
  const { reportPath, temporaryPath } = paths;

  await mkdir(dirname(reportPath), { recursive: true });

  try {
    await writeFile(
      temporaryPath,
      `${JSON.stringify(parsedReport, null, 2)}\n`,
      {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      }
    );
    await rename(temporaryPath, reportPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

async function readLocalReadinessReport(
  reportPath: string
): Promise<FactoryAgentReadinessReport | null> {
  try {
    const reportContents = await readFile(reportPath, 'utf8');
    return LocalAgentReadinessReportSchema.parse(JSON.parse(reportContents));
  } catch (error) {
    if (getErrorCode(error) !== 'ENOENT') {
      logWarn(
        '[readiness] Local Agent Readiness report is invalid or unreadable'
      );
    }
    return null;
  }
}

/** Number of reports to fetch per API request when paginating */
const PREVIOUS_REPORT_FETCH_PAGE_SIZE = 100;
/** Maximum number of reports to search through when looking for a matching repo */
const PREVIOUS_REPORT_MAX_SEARCH_DEPTH = 1000;
const previousReportSchema =
  AgentReadinessReportListResponseSchema.shape.reports.element.extend({
    privacyLevel: z.nativeEnum(SessionPrivacyLevel).optional().catch(undefined),
  });
const reportListEnvelopeSchema = AgentReadinessReportListResponseSchema.extend({
  reports: z.array(z.unknown()),
});

/**
 * Result-typed variant that distinguishes transient failure (network,
 * auth, 5xx) from "search completed and no matching report exists". Used
 * by the readiness-hint subsystem so it can cache the latter without
 * silencing the no-report nudge after a flaky network round-trip.
 */
export async function fetchPreviousReadinessReportResult(
  repoUrl: string,
  options: FetchPreviousReadinessReportOptions
): Promise<FetchPreviousReadinessReportResult> {
  const normalizedRepoUrl = normalizeRepoUrl(sanitizeGitRemoteUrl(repoUrl));

  if (options.localReportPath) {
    const localReport = await readLocalReadinessReport(options.localReportPath);
    const localRepoUrl = localReport
      ? normalizeRepoUrl(sanitizeGitRemoteUrl(localReport.repoUrl ?? ''))
      : undefined;
    const legacyRepoUrl = normalizeRepoUrl(
      sanitizeGitRemoteUrl(options.legacyLocalRepoUrl ?? '')
    );
    if (
      localReport &&
      (localRepoUrl === normalizedRepoUrl ||
        (legacyRepoUrl !== '' && localRepoUrl === legacyRepoUrl))
    ) {
      return { ok: true, report: localReport };
    }
  }

  if (options.listReports === null) {
    return { ok: true, report: null };
  }

  try {
    if (!normalizedRepoUrl) {
      return { ok: false };
    }

    let startAfter: string | undefined;
    let totalChecked = 0;
    const seen = new Set<string>();
    let droppedRows = false;

    // Sequential pagination is intentional - we stop as soon as we find a match
    while (totalChecked < PREVIOUS_REPORT_MAX_SEARCH_DEPTH) {
      const params = new URLSearchParams({
        limit: String(PREVIOUS_REPORT_FETCH_PAGE_SIZE),
        repoUrl: normalizedRepoUrl,
      });
      if (startAfter) {
        params.set('startAfter', startAfter);
      }
      const response = await options.listReports(params);
      if (!response.ok) {
        throw new MetaError('Readiness report search failed.', {
          code: response.status,
        });
      }
      const envelope = reportListEnvelopeSchema.safeParse(
        await response.json()
      );
      if (!envelope.success) {
        throw new MetaError('Invalid readiness report list response.');
      }
      const { reports: items, nextStartAfter } = envelope.data;
      const reports = readableListSchema(previousReportSchema).parse(items);
      if (reports.length !== items.length) {
        droppedRows = true;
        logWarn('[readiness] Dropped unreadable report rows', {
          count: items.length - reports.length,
          totalCount: items.length,
        });
      }

      // Find matching report for this repo (reports are ordered by createdAt desc)
      const matchingReport = reports.find(
        (r) =>
          normalizeRepoUrl(sanitizeGitRemoteUrl(r.repoUrl || '')) ===
          normalizedRepoUrl
      );

      if (matchingReport) return { ok: true, report: matchingReport };

      totalChecked += nextStartAfter
        ? PREVIOUS_REPORT_FETCH_PAGE_SIZE
        : reports.length;
      if (!nextStartAfter) {
        // An unreadable row might have been the match; do not cache absence.
        return !droppedRows ? { ok: true, report: null } : { ok: false };
      }
      if (seen.has(nextStartAfter)) {
        throw new MetaError('Readiness report cursor did not advance.');
      }
      seen.add(nextStartAfter);
      startAfter = nextStartAfter;
    }

    return { ok: false };
  } catch (error) {
    // Transport, JSON and schema errors may quote credentials or report data.
    logWarn('Failed to fetch previous readiness report', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { ok: false, error };
  }
}
