import { z } from 'zod';

import { MachineConnectionType } from '../../session/enums';

/** Hosted aliases retain truthy plural precedence and exact criterion spelling. */
export const CloudSyncRemediationSessionsQuerySchema = z
  .object({
    repoUrl: z.string().min(1),
    criterionId: z.string().optional(),
    criterionIds: z.string().optional(),
  })
  .transform(({ repoUrl, criterionId, criterionIds }, context) => {
    const ids = [
      ...new Set(
        criterionIds
          ? criterionIds.split(',').filter(Boolean)
          : criterionId
            ? [criterionId]
            : []
      ),
    ];
    if (ids.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['criterionIds'],
        message: 'criterionId or criterionIds is required',
      });
    }
    return { repoUrl, criterionIds: ids };
  });

export const CloudSyncRemediationSessionsResponseSchema = z.object({
  sessionsByCriterion: z.record(
    z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        createdAt: z.string(),
        hostId: z.string().optional(),
        computerId: z.string().optional(),
        machineConnectionType: z
          .nativeEnum(MachineConnectionType)
          .optional()
          .catch(undefined),
      })
    )
  ),
});
