import { z } from 'zod';

import {
  ScriptFailureCategory,
  ToolExecutionErrorType,
  ToolResultSystemErrorType,
} from './enums';

export const GenericToolExecutionOutputSchema = z.union([
  z.record(z.string(), z.any()),
  z.string(),
  z.array(z.union([z.string(), z.record(z.string(), z.any())])),
]);

export type GenericToolExecutionOutput = z.infer<
  typeof GenericToolExecutionOutputSchema
>;

export const ScriptFailureSchema = z.discriminatedUnion('category', [
  z
    .object({
      category: z.literal(ScriptFailureCategory.NestedTool),
      toolErrorType: z
        .union([
          z.nativeEnum(ToolResultSystemErrorType),
          z.nativeEnum(ToolExecutionErrorType),
        ])
        .optional(),
    })
    .strict(),
  z
    .object({
      category: z.enum([
        ScriptFailureCategory.ProgramSyntax,
        ScriptFailureCategory.ProgramRuntime,
        ScriptFailureCategory.OutputLimit,
        ScriptFailureCategory.TaskCleanup,
        ScriptFailureCategory.WorkerStartup,
        ScriptFailureCategory.WorkerRuntime,
        ScriptFailureCategory.Persistence,
        ScriptFailureCategory.RunNotFound,
        ScriptFailureCategory.Unknown,
      ]),
    })
    .strict(),
]);

export type ScriptFailure = z.infer<typeof ScriptFailureSchema>;
