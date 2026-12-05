import { z } from 'zod';
import zodToJsonSchema from 'zod-to-json-schema';

import { GenericToolExecutionOutputSchema } from '@factory/common/session';

import { FactoryTool, InputJSONSchema, ScriptPath } from './types';

type CreateToolParams<TInputSchema extends z.ZodTypeAny> = Omit<
  FactoryTool,
  | 'inputSchema'
  | 'inputZodSchema'
  | 'outputSchemas'
  | 'streamingSchemas'
  | 'isMcpTool'
  | 'source'
  | 'scriptPath'
> & {
  inputSchema: TInputSchema;
  /** Defaults to `[llmId]`, a root binding such as `tools.Read`. */
  scriptPath?: ScriptPath;
  // Optional schema to send to LLM (defaults to inputSchema if not provided)
  // Useful when you want to simplify what the LLM sees while keeping
  // executor flexibility to handle edge cases
  llmInputSchema?: z.ZodType;
  outputSchemas?: FactoryTool['outputSchemas'];
  streamingSchemas?: FactoryTool['streamingSchemas'];
};

export function createTool<TInputSchema extends z.ZodTypeAny>(
  tool: CreateToolParams<TInputSchema>
): FactoryTool<TInputSchema> {
  const inputZodSchema = tool.inputSchema;
  const llmInputZodSchema = tool.llmInputSchema ?? tool.inputSchema;
  let outputSchemas = tool.outputSchemas;
  if (!outputSchemas) {
    // we only expect tools to satisfy the result schema, as tools do not
    // need to provide updates
    outputSchemas = {
      result: GenericToolExecutionOutputSchema,
      updates: undefined,
    };
  }
  // Tool modules evaluate on the daemon's ready path, and the JSON schema is
  // only read once a request carries the tool, so convert on first read.
  let inputJsonSchema: InputJSONSchema | undefined;
  const newTool: FactoryTool<TInputSchema> = {
    ...tool,
    scriptPath: tool.scriptPath ?? [tool.llmId],
    get inputSchema(): InputJSONSchema {
      inputJsonSchema ??= zodToJsonSchema(llmInputZodSchema) as InputJSONSchema;
      return inputJsonSchema;
    },
    inputZodSchema,
    outputSchemas,
    streamingSchemas: tool.streamingSchemas,
    isMcpTool: false,
    source: 'native',
  };
  return newTool;
}
