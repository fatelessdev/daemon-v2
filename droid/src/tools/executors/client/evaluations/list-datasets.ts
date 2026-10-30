import { ListDatasetsResponseSchema } from '@factory/common/api/datasets';
import {
  EvaluationDatasetScope,
  PublicEvaluationDatasetsResponseSchema,
} from '@factory/common/api/v0/evaluations';
import { listDatasetsSchema } from '@factory/droid-core/tools/definitions/cli';
import { formatFactoryDatasetRef } from '@factory/utils/evaluations';

import {
  EvaluationToolExecutor,
  getHttpStatus,
  paginate,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';

import type { ListDatasetsResult } from '@factory/droid-core/tools/definitions/cli';
import type { z } from 'zod';

const MAX_VERSIONS_PER_DATASET = 10;

type CatalogStatus = NonNullable<ListDatasetsResult['catalogs']['public']>;

function toCatalogStatus(result: PromiseSettledResult<unknown>): CatalogStatus {
  if (result.status === 'fulfilled') return 'available';
  return getHttpStatus(result.reason) === 403 ? 'forbidden' : 'failed';
}

export class ListDatasetsCliExecutor extends EvaluationToolExecutor<
  typeof listDatasetsSchema,
  ListDatasetsResult
> {
  protected readonly inputSchema = listDatasetsSchema;

  protected readonly action = 'list evaluation datasets';

  protected readonly oversizeMessage =
    'Dataset page exceeds the 64 KB output limit. Retry with a smaller limit and the same cursor. No rows have been truncated.';

  protected readonly failureNote = 'This is not an empty dataset catalog.';

  protected async run(
    { scope, limit, cursor }: z.output<typeof listDatasetsSchema>,
    signal: AbortSignal | undefined
  ): Promise<ListDatasetsResult> {
    const includesOrganization = scope !== EvaluationDatasetScope.Public;
    const includesPublic = scope !== EvaluationDatasetScope.Organization;
    const [organization, publicCatalog] = await Promise.allSettled([
      includesOrganization
        ? requestEvaluationsApi(
            '/api/v0/datasets',
            ListDatasetsResponseSchema,
            signal
          )
        : undefined,
      includesPublic
        ? requestEvaluationsApi(
            '/api/v0/evaluations/datasets/public',
            PublicEvaluationDatasetsResponseSchema,
            signal
          )
        : undefined,
    ]);
    const failures = [organization, publicCatalog].filter(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (
      failures.length ===
      Number(includesOrganization) + Number(includesPublic)
    )
      throw failures[0].reason;

    const organizationValue =
      organization.status === 'fulfilled' ? organization.value : undefined;
    const publicValue =
      publicCatalog.status === 'fulfilled' ? publicCatalog.value : undefined;
    const datasets: ListDatasetsResult['datasets'] = [
      ...(organizationValue?.datasets ?? []).map((dataset) => ({
        scope: EvaluationDatasetScope.Organization,
        name: dataset.name,
        versionCount: dataset.versions.length,
        versions: dataset.versions
          .slice(0, MAX_VERSIONS_PER_DATASET)
          .map((version) => ({
            version: version.version,
            reference: formatFactoryDatasetRef(version),
            digest: version.digest,
            taskCount: version.taskCount,
          })),
      })),
      ...(publicValue?.datasets ?? []).map((dataset) => ({
        scope: EvaluationDatasetScope.Public,
        source: dataset.source,
        name: dataset.name,
        description: dataset.versions[0].description,
        versionCount: dataset.versions.length,
        versions: dataset.versions
          .slice(0, MAX_VERSIONS_PER_DATASET)
          .map((version) => ({
            version: version.version,
            reference: version.reference,
            digest: version.digest ?? null,
            taskCount: version.taskCount ?? null,
            withdrawn: version.hub?.withdrawn,
          })),
      })),
    ];

    const { page, pagination } = paginate(datasets, limit, cursor);
    return {
      datasets: page,
      catalogs: {
        ...(includesOrganization
          ? { organization: toCatalogStatus(organization) }
          : {}),
        ...(includesPublic ? { public: toCatalogStatus(publicCatalog) } : {}),
      },
      pagination,
    };
  }
}
