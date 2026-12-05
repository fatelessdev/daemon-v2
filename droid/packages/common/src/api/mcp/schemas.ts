import { z } from 'zod';

import { TOOL_CALL_ID_MAX_LENGTH } from '../connectors/constants';
import {
  ToolCallAttributionSchema,
  ToolCallMessageIdSchema,
} from '../connectors/schemas';
import {
  MCP_SERVER_NAME_MAX_LENGTH,
  MCP_TOOL_INVOCATION_OUTCOME,
  MCP_TOOL_NAME_MAX_LENGTH,
} from './constants';

export const RecordMcpToolInvocationRequestSchema = z.object({
  server: z.string().min(1).max(MCP_SERVER_NAME_MAX_LENGTH),
  toolName: z.string().min(1).max(MCP_TOOL_NAME_MAX_LENGTH),
  outcome: z.nativeEnum(MCP_TOOL_INVOCATION_OUTCOME),
  sessionId: z.string().min(1).max(TOOL_CALL_ID_MAX_LENGTH).optional(),
  messageId: ToolCallMessageIdSchema,
  attribution: ToolCallAttributionSchema,
});
