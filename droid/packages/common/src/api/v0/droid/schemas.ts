import { z } from 'zod';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

import { ComputerResourcesRequestSchema } from '../computers/schemas';
import { SandboxEnvironmentTargetSelectorConstraintSchema } from '../environments/schemas';
import { DroidExecuteTargetKind } from './enums';

// Each variant lists the other known selectors as `never` so the published
// OpenAPI contract rejects them, matching the ingress selector constraint,
// while unrelated future keys still pass through.
export const DroidEnvironmentTargetSchema = z
  .object({
    kind: z.literal(DroidExecuteTargetKind.Environment),
    environmentId: z.string().trim().min(1),
    templateId: z.never().optional(),
    executionTemplateId: z.never().optional(),
    computerId: z.never().optional(),
    sourceComputerId: z.never().optional(),
    sessionId: z.never().optional(),
  })
  .strip();

export const DroidComputerTargetSchema = z
  .object({
    kind: z.literal(DroidExecuteTargetKind.Computer),
    computerId: z.string().min(1),
    environmentId: z.never().optional(),
    templateId: z.never().optional(),
    executionTemplateId: z.never().optional(),
    sourceComputerId: z.never().optional(),
    sessionId: z.never().optional(),
  })
  .strip();

const DroidExecuteTargetRequestFieldsSchema = z.discriminatedUnion('kind', [
  DroidEnvironmentTargetSchema,
  z
    .object({
      kind: z.literal(DroidExecuteTargetKind.Template),
      templateId: z.string().trim().min(1),
      environmentId: z.never().optional(),
      executionTemplateId: z.never().optional(),
      computerId: z.never().optional(),
      sourceComputerId: z.never().optional(),
      sessionId: z.never().optional(),
    })
    .strip(),
  DroidComputerTargetSchema,
  z
    .object({
      kind: z.literal(DroidExecuteTargetKind.Session),
      sessionId: z.string().min(1),
      environmentId: z.never().optional(),
      templateId: z.never().optional(),
      executionTemplateId: z.never().optional(),
      computerId: z.never().optional(),
      sourceComputerId: z.never().optional(),
    })
    .strip(),
]);

/** Legacy template targets are decoded once at HTTP ingress. */
const [firstDroidTargetFields, ...remainingDroidTargetFields] =
  DroidExecuteTargetRequestFieldsSchema.options;
const DroidExecuteTargetSchema = z
  .discriminatedUnion('kind', [
    firstDroidTargetFields.passthrough(),
    ...remainingDroidTargetFields.map((fields) => fields.passthrough()),
  ])
  .superRefine((target, context) => {
    const result =
      SandboxEnvironmentTargetSelectorConstraintSchema.safeParse(target);
    if (!result.success)
      for (const issue of result.error.issues) context.addIssue(issue);
  })
  .transform((target, context) => {
    const result = DroidExecuteTargetRequestFieldsSchema.safeParse(target);
    if (!result.success) {
      for (const issue of result.error.issues) context.addIssue(issue);
      return z.NEVER;
    }
    return result.data;
  })
  .transform((target) =>
    target.kind === DroidExecuteTargetKind.Template
      ? {
          kind: DroidExecuteTargetKind.Environment as const,
          environmentId: target.templateId,
        }
      : target
  );

/** A size applies only to the fresh computer an environment target launches. */
export const EnvironmentTargetSizingConstraintSchema = wireRole(
  z
    .object({
      target: z.object({ kind: z.string() }).passthrough(),
      computerResources: z.unknown(),
    })
    .passthrough()
    .superRefine((request, context) => {
      if (
        request.computerResources !== undefined &&
        request.target.kind !== DroidExecuteTargetKind.Environment
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['computerResources'],
          message: 'computerResources requires an environment target.',
        });
      }
    }),
  'write'
);

export const DroidExecuteRequestSchema = z
  .object({
    prompt: z.string().trim().min(1),
    target: DroidExecuteTargetSchema,
    model: z.string().min(1).optional(),
    reasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
    computerResources: ComputerResourcesRequestSchema.optional().describe(
      'Size of the fresh computer. Only allowed with an environment target.'
    ),
  })
  .strip()
  .superRefine((request, context) => {
    const sizing = EnvironmentTargetSizingConstraintSchema.safeParse(request);
    if (!sizing.success)
      for (const issue of sizing.error.issues) context.addIssue(issue);
    if (
      request.target.kind === DroidExecuteTargetKind.Session &&
      (request.model !== undefined || request.reasoningEffort !== undefined)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['target'],
        message:
          'Model settings cannot be changed when continuing an existing session.',
      });
    }
  });

export const DroidExecuteResponseSchema = z
  .object({
    sessionId: z.string().min(1),
    computerId: z.string().min(1),
    messageId: z.string().min(1),
  })
  .strict();
