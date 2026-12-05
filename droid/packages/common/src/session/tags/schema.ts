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

/**
 * Metadata on the `external-import` session tag. Every value is a string, as
 * on every tag. A persisted-read schema: no limits, and unknown keys are
 * dropped so a newer writer's fields do not break an older reader.
 */
export const ExternalImportTagMetadataSchema = z.object({
  /** The source tool: `claude-code`, `codex` or `cursor`; open for later tools. */
  source: z.string(),
  /** The id the source tool gave the session. */
  sourceSessionId: z.string(),
  /** ISO 8601 time at which this file pair was written. */
  importedAt: z.string(),
  /** Decimal string of the importer's format version. */
  importerVersion: z.string(),
  /** `full` or `transcript_only`; open for later values. */
  fidelity: z.string(),
  /**
   * Comma-separated `ExternalImportSessionFlag` values the session was
   * written with, such as `folder_missing` or `remote`; absent when none.
   */
  flags: z.string().optional(),
});

export type ExternalImportTagMetadata = z.infer<
  typeof ExternalImportTagMetadataSchema
>;
