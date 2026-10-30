import z from 'zod';

import { DaemonDroidMethod } from './enums';
import { BugReportSourceSchema, JsonRpcBaseRequestSchema } from '../../shared';

// SUBMIT_BUG_REPORT - create and upload a bug report
const DaemonSubmitBugReportRequestParamsSchema = z.object({
  sessionId: z.string(),
  userComment: z.string(),
  clientLogs: z.string().optional(),
  source: BugReportSourceSchema.optional(),
  // Logs from the TUI that filed the report, when the session runs on another
  // machine. Kept apart from clientLogs, which carries web/desktop console logs.
  tuiLogs: z.string().optional(),
});

export const DaemonSubmitBugReportRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.SUBMIT_BUG_REPORT),
    params: DaemonSubmitBugReportRequestParamsSchema,
  });

export const DaemonSubmitBugReportResultSchema = z.object({
  bugReportId: z.string(),
});
