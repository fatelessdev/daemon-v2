import { z } from 'zod';

/**
 * Structured metadata on the `automation-run-context` session tag. String
 * record on the wire like every tag; unknown keys are ignored so a newer
 * writer's fields ride along for an older reader. A persisted-read schema,
 * so it carries no limits: `getAutomationRunContext` in `@factory/utils`
 * decides what an empty id means, and `buildAutomationRunContextTag` keeps
 * empty ids off the tag.
 */
export const AutomationRunContextTagMetadataSchema = z.object({
  /** The automation's local id (directory slug). */
  automationId: z.string(),
  /** The automation's cloud record id, when the run knew it. */
  automationUuid: z.string().optional(),
  /** The run session whose work this session does. */
  runSessionId: z.string(),
});

export type AutomationRunContextTagMetadata = z.infer<
  typeof AutomationRunContextTagMetadataSchema
>;
