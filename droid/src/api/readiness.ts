import { z } from 'zod';

import {
  CustomCriterionRepoTargeting,
  ReadinessCriterionScope,
  ReadinessLevel,
} from '@factory/common/agentReadiness';
import {
  AgentReadinessReportUploadResponseSchema,
  ListCustomReadinessCriteriaResponseSchema,
} from '@factory/common/api/agent-readiness';
import { BackendRoute } from '@factory/common/api/backend';
import { fetchPreviousReadinessReportResult as readPreviousReport } from '@factory/droid-core/api/readiness';
import { logWarn } from '@factory/logging';
import { AuthenticationError, MetaError } from '@factory/logging/errors';
import {
  getCustomerPremOrigin,
  hasConfiguredTokenSourceSync,
} from '@factory/runtime/auth';
import { sanitizeGitRemoteUrl } from '@factory/utils/agentReadiness';

import { BackendClient } from '@/api/BackendClient';
import { parseEachDroppingUnreadable } from '@/api/schemas';
import { getEnv, getRuntimeAuthConfig, isAirgapEnabled } from '@/environment';

import type { AgentReadinessReportUploadSchema } from '@factory/common/agentReadiness';
import type { FetchPreviousReadinessReportOptions } from '@factory/droid-core/api/types';

const promptCriterionSchema =
  ListCustomReadinessCriteriaResponseSchema.shape.criteria.element.extend({
    scope: z.nativeEnum(ReadinessCriterionScope),
    repoTargeting: z.nativeEnum(CustomCriterionRepoTargeting),
    level: z.nativeEnum(ReadinessLevel),
  });
const criteriaEnvelopeSchema = ListCustomReadinessCriteriaResponseSchema.extend(
  {
    criteria: z.array(z.unknown()),
  }
);

/** Match native persistence without changing hosted repository keys. */
export function sanitizeReadinessRepoUrl(repoUrl: string): string {
  return sanitizeGitRemoteUrl(repoUrl, {
    repositoryIdentity: !!getCustomerPremOrigin(getRuntimeAuthConfig()),
  });
}

export function fetchPreviousReadinessReportResult(
  repoUrl: string,
  options: Omit<
    FetchPreviousReadinessReportOptions,
    'listReports' | 'legacyLocalRepoUrl'
  > & {
    signal?: AbortSignal;
  } = {}
) {
  return readPreviousReport(sanitizeReadinessRepoUrl(repoUrl), {
    localReportPath: options.localReportPath,
    legacyLocalRepoUrl: repoUrl,
    listReports: isAirgapEnabled()
      ? null
      : (query) => {
          options.signal?.throwIfAborted();
          if (!hasConfiguredTokenSourceSync(getRuntimeAuthConfig())) {
            throw new AuthenticationError(
              'Readiness report search requires a credential.'
            );
          }
          return new BackendClient().request({
            route: BackendRoute.ListReadinessReports,
            query,
            init: { signal: options.signal },
          });
        },
  });
}

/** Optional enrichment: unavailable criteria never block local evaluation. */
export async function fetchCustomReadinessCriteria(signal?: AbortSignal) {
  if (isAirgapEnabled()) return [];
  try {
    const response = await new BackendClient().request({
      route: BackendRoute.ListReadinessCriteria,
      init: { signal },
    });
    const envelope = criteriaEnvelopeSchema.safeParse(await response.json());
    if (!envelope.success) {
      throw new MetaError('Invalid readiness criteria response.');
    }
    return parseEachDroppingUnreadable(
      envelope.data.criteria,
      promptCriterionSchema,
      '[readiness] Dropped unreadable custom criteria'
    ).filter((criterion) => criterion.enabled);
  } catch (error) {
    signal?.throwIfAborted();
    logWarn('[readiness] Custom criteria unavailable', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return [];
  }
}

/** Destination admission belongs to the selected server, not the CLI. */
export async function uploadReadinessReport(
  body: z.input<typeof AgentReadinessReportUploadSchema>,
  signal?: AbortSignal
) {
  const response = await new BackendClient().request({
    route: BackendRoute.UploadReadinessReport,
    init: {
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  });
  const parsed = AgentReadinessReportUploadResponseSchema.safeParse(
    await response.json()
  );
  if (!parsed.success || !parsed.data.success) {
    throw new MetaError('Invalid readiness report upload acknowledgment.');
  }
  return parsed.data;
}

/** Customer auth supplies no qualified dashboard origin; never infer one. */
export function getReadinessAppBaseUrl(): string | undefined {
  return getCustomerPremOrigin(getRuntimeAuthConfig())
    ? undefined
    : getEnv().appBaseUrl;
}
