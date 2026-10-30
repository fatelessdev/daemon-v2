import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import {
  AgentReadinessReportUploadSchema,
  READINESS_CRITERIA,
} from '@factory/common/agentReadiness';
import { logWarn } from '@factory/logging';
import {
  normalizeRepoUrl,
  sanitizeGitRemoteUrl,
} from '@factory/utils/agentReadiness';
import { getErrorCode } from '@factory/utils/errors';

import { getFactoryApiConfig } from './config';
import { fetch } from './fetch';

import type {
  FetchPreviousReadinessReportOptions,
  FetchPreviousReadinessReportResult,
} from './types';
import type {
  CustomReadinessCriterionDefinition,
  FactoryAgentReadinessReport,
} from '@factory/common/agentReadiness';

const localAgentReadinessReportSchema = AgentReadinessReportUploadSchema.omit({
  sessionId: true,
})
  .extend({
    reportId: z.string().min(1),
    createdAt: z.number().nonnegative(),
    sourceSessionId: z.string().min(1),
  })
  .superRefine((report, ctx) => {
    const missingCriteria = READINESS_CRITERIA.filter(
      (criterion) => !Object.hasOwn(report.report, criterion.id)
    );
    if (missingCriteria.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['report'],
        message: `Missing required readiness criteria: ${missingCriteria
          .map((criterion) => criterion.id)
          .join(', ')}`,
      });
    }
  });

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
  report: FactoryAgentReadinessReport
): Promise<void> {
  const parsedReport = localAgentReadinessReportSchema.parse(report);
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
    return localAgentReadinessReportSchema.parse(JSON.parse(reportContents));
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

/**
 * Result-typed variant that distinguishes transient failure (network,
 * auth, 5xx) from "search completed and no matching report exists". Used
 * by the readiness-hint subsystem so it can cache the latter without
 * silencing the no-report nudge after a flaky network round-trip.
 */
export async function fetchPreviousReadinessReportResult(
  repoUrl: string,
  options: FetchPreviousReadinessReportOptions = {}
): Promise<FetchPreviousReadinessReportResult> {
  const normalizedRepoUrl = normalizeRepoUrl(sanitizeGitRemoteUrl(repoUrl));

  if (options.localReportPath) {
    const localReport = await readLocalReadinessReport(options.localReportPath);
    if (
      localReport &&
      normalizeRepoUrl(sanitizeGitRemoteUrl(localReport.repoUrl ?? '')) ===
        normalizedRepoUrl
    ) {
      return { ok: true, report: localReport };
    }
  }

  if (options.skipRemote) {
    return { ok: true, report: null };
  }

  try {
    const globalConfig = getFactoryApiConfig();

    // Skip fetching if no auth is configured (e.g., in test scripts)
    if (!globalConfig?.getHeaders || !normalizedRepoUrl) {
      return { ok: false };
    }

    let startAfter: string | undefined;
    let totalChecked = 0;

    // Sequential pagination is intentional - we stop as soon as we find a match
    while (totalChecked < PREVIOUS_REPORT_MAX_SEARCH_DEPTH) {
      const params = new URLSearchParams({
        limit: String(PREVIOUS_REPORT_FETCH_PAGE_SIZE),
        repoUrl: normalizedRepoUrl,
      });
      if (startAfter) {
        params.set('startAfter', startAfter);
      }
      const url = `/api/organization/agent-readiness-reports?${params.toString()}`;

      const response = await fetch(
        url,
        {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
          },
        },
        globalConfig
      );

      const { reports, nextStartAfter } = (await response.json()) as {
        reports: FactoryAgentReadinessReport[];
        nextStartAfter?: string;
      };

      if (reports.length === 0 && !nextStartAfter) break;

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
      startAfter = nextStartAfter;

      if (!startAfter) break;
    }

    return { ok: true, report: null };
  } catch (error) {
    logWarn('Failed to fetch previous readiness report', {
      error,
      repoUrl: sanitizeGitRemoteUrl(repoUrl),
    });
    return { ok: false, error };
  }
}

/**
 * Legacy variant that collapses transient failures and "no report found"
 * to `null`. Prefer `fetchPreviousReadinessReportResult` in new code.
 */
export async function fetchPreviousReadinessReport(
  repoUrl: string,
  options: FetchPreviousReadinessReportOptions = {}
): Promise<FactoryAgentReadinessReport | null> {
  const result = await fetchPreviousReadinessReportResult(repoUrl, options);
  if (result.ok) return result.report;
  return null;
}

/**
 * Fetches the organization's custom readiness criteria for inclusion in the
 * readiness evaluation prompt. Degrades to an empty list when no API auth is
 * configured (e.g. test scripts) or the request fails: a transient failure
 * should skip custom criteria rather than block the report run.
 */
export async function fetchCustomReadinessCriteria(): Promise<
  CustomReadinessCriterionDefinition[]
> {
  try {
    const globalConfig = getFactoryApiConfig();
    if (!globalConfig?.getHeaders) {
      return [];
    }

    const response = await fetch(
      '/api/organization/agent-readiness-reports/custom-criteria',
      {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      },
      globalConfig
    );

    const { criteria } = (await response.json()) as {
      criteria: CustomReadinessCriterionDefinition[];
    };
    return Array.isArray(criteria) ? criteria : [];
  } catch (error) {
    logWarn('Failed to fetch custom readiness criteria', { error });
    return [];
  }
}
