import z from 'zod';

const CronExpressionSchema = z
  .string()
  .trim()
  .regex(/^(\S+\s+){4}\S+$/, 'Expected a standard 5-field cron expression');

// Action-specific fields stay flat and are enforced with `superRefine` rather
// than a discriminated union because the Anthropic API rejects a union at the
// schema root: "input_schema does not support oneOf, allOf, or anyOf at the top
// level". Adding a top-level `type: "object"` alongside the union does not help;
// the request still fails. Our provider converters preserve `anyOf` fine, so the
// constraint is the API, not the serialization path. The tradeoff is that
// `superRefine` does not survive `zodToJsonSchema`, so the wire schema marks only
// `action` as required and the per-action contract is enforced at runtime.
/** Input contract for creating, listing, pausing, resuming, and cancelling session prompt loops. */
export const LoopToolInputSchema = z
  .object({
    action: z
      .enum(['create', 'list', 'pause', 'resume', 'cancel'])
      .describe(
        'Operation to perform: create, list, pause, resume, or cancel.'
      ),
    prompt: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Recurring prompt. Required when action is "create".'),
    cron: CronExpressionSchema.optional().describe(
      '5-field cron expression in UTC. Pure step cadences are anchored to loop creation.'
    ),
    loopId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Loop ID returned by the "list" action. Required when action is "pause", "resume", or "cancel".'
      ),
    runImmediately: z
      .boolean()
      .optional()
      .describe(
        'Also fire once on creation. Defaults to true; only valid for action "create".'
      ),
  })
  .superRefine((data, ctx) => {
    const addRequiredIssue = (field: 'prompt' | 'cron' | 'loopId'): void => {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: `"${field}" is required when action is "${data.action}".`,
      });
    };
    const rejectField = (
      field: 'prompt' | 'cron' | 'loopId' | 'runImmediately'
    ): void => {
      if (data[field] === undefined) return;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: `"${field}" is not valid when action is "${data.action}".`,
      });
    };

    switch (data.action) {
      case 'create':
        if (data.prompt === undefined) addRequiredIssue('prompt');
        if (data.cron === undefined) addRequiredIssue('cron');
        rejectField('loopId');
        break;
      case 'list':
        rejectField('prompt');
        rejectField('cron');
        rejectField('loopId');
        rejectField('runImmediately');
        break;
      case 'pause':
      case 'resume':
      case 'cancel':
        if (data.loopId === undefined) addRequiredIssue('loopId');
        rejectField('prompt');
        rejectField('cron');
        rejectField('runImmediately');
        break;
      default:
        break;
    }
  });
