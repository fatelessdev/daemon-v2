import {
  ListDatasetLinksResponseSchema,
  ListDatasetsResponseSchema,
} from '@factory/common/api/datasets';
import { DROID_COMMAND_NAMES } from '@factory/droid-sdk-core/protocol/tools';

import {
  listDatasetsResultSchema,
  listDatasetsSchema,
} from '@/tools/executors/client/evaluations/schemas';
import {
  evaluationCommand,
  paginate,
  requestEvaluationsApi,
} from '@/tools/executors/client/evaluations/shared';
import type { ListDatasetsResult } from '@/tools/executors/client/evaluations/types';

export const listDatasetsCommand = evaluationCommand({
  name: DROID_COMMAND_NAMES.EvalsDatasetsList,
  replaces: ['list-datasets-cli', 'ListDatasets'],
  description:
    "List the organization's evaluation datasets with their current task counts, and the datasets linked to GitHub repositories you can read. Pass a dataset name to evals datasets read or evals runs create.",
  input: listDatasetsSchema,
  result: listDatasetsResultSchema,
  readOnly: true,
  request: {
    action: 'list evaluation datasets',
    failureNote: 'This is not an empty dataset catalog.',
  },
  oversizeMessage:
    'Dataset page exceeds the 64 KB output limit. Retry with a smaller limit and the same cursor. No rows have been truncated.',
  async run({ limit, cursor }, signal): Promise<ListDatasetsResult> {
    const { datasets } = await requestEvaluationsApi(
      '/api/v0/datasets',
      ListDatasetsResponseSchema,
      signal
    );
    const { links } = await requestEvaluationsApi(
      '/api/v0/datasets/links',
      ListDatasetLinksResponseSchema,
      signal
    );
    const { page, pagination } = paginate(
      datasets.map(({ name, digest, taskCount, visibility, publishedAt }) => ({
        name,
        digest,
        taskCount,
        visibility,
        publishedAt,
      })),
      limit,
      cursor
    );
    return { datasets: page, links, pagination };
  },
});
