import { SessionSummaryEventSchema } from '@factory/common/session/summary';

export const SummaryTypeSchema = SessionSummaryEventSchema.innerType().pick({
  type: true,
});
