import Ajv, { AnySchemaObject, ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import { z } from 'zod';

import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { isRecord } from '@factory/utils/json';

import { TOOL_INPUT_SCHEMA_POLICY } from './constants';

import type { SchemaReading } from './types';

// Built on first validation: the module evaluates on the daemon's ready path.
let ajv: Ajv | undefined;

function getAjv(): Ajv {
  ajv ??= addFormats(
    new Ajv({
      ...TOOL_INPUT_SCHEMA_POLICY,
      allErrors: true,
    })
  );
  return ajv;
}

interface DescribedParameter {
  /**
   * Whether the root `required` names it. Only true is a claim: other
   * keywords (`dependentRequired`, `if`/`then`, a branch reached through a
   * `$ref`) and Zod refinements can require a parameter it leaves false.
   */
  required: boolean;
  type: string | undefined;
  description: string;
}

/** A `type` as the schema wrote it: one name, or several joined with commas. */
function typeLabel(type: unknown): string | undefined {
  if (typeof type === 'string') return type;
  if (Array.isArray(type) && type.every((name) => typeof name === 'string')) {
    return type.join(',');
  }
  return undefined;
}

/**
 * The root parameters of `schema` as a reading applied them, or undefined
 * behind a root `$ref`: a reading that ignores the keywords beside it applies
 * none of the root's, and no reading's target is known without the compiler.
 * A property declared through a `$ref` contributes only its name under such a
 * reading (`ignoreKeywordsWithRef`); otherwise its own type and description.
 */
function describeParameters(
  schema: Readonly<Record<string, unknown>>,
  ignoreKeywordsWithRef: boolean | undefined
): Map<string, DescribedParameter> | undefined {
  if (typeof schema.$ref === 'string') return undefined;
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((name) => typeof name === 'string')
      : []
  );
  const parameters = new Map<string, DescribedParameter>();
  const properties = isRecord(schema.properties) ? schema.properties : {};
  for (const [name, declaration] of Object.entries(properties)) {
    const applied: Record<string, unknown> =
      isRecord(declaration) &&
      !(ignoreKeywordsWithRef && typeof declaration.$ref === 'string')
        ? declaration
        : {};
    parameters.set(name, {
      required: required.has(name),
      type: typeLabel(applied.type),
      description:
        typeof applied.description === 'string' ? applied.description : '',
    });
  }
  return parameters;
}

function constructSchemaGuidance(
  toolId: string,
  parameters: ReadonlyMap<string, DescribedParameter>
): string {
  const parametersGuide = Array.from(parameters)
    .map(
      ([field, prop]) =>
        `- ${field}${prop.required ? ' (required)' : ''}: ${prop.description}`
    )
    .join('\n');

  return `Tool "${toolId}" accepts the following parameters:\n${parametersGuide}\n\nPlease retry with valid parameters.`;
}

function formatHumanError(
  error: string,
  parameters: ReadonlyMap<string, DescribedParameter>
): string {
  const formattedError = error.replace(/data\//g, '');
  const schemaInfo = Array.from(parameters)
    .map(([propName, propDetails]) => {
      const type = propDetails.type || 'any';
      return `  ${propName}${propDetails.required ? ' (required)' : ''}: ${type}`;
    })
    .join('\n');

  return `Schema validation failed: ${formattedError}\n\nExpected parameters:\n${schemaInfo}`;
}

/** The wordings of a rejection, with guidance when the parameters are known. */
function formatRejection(
  toolId: string,
  error: string,
  parameters: ReadonlyMap<string, DescribedParameter> | undefined
): { llmError: string; humanError: string } {
  return {
    llmError: parameters
      ? `${error}\n\n${constructSchemaGuidance(toolId, parameters)}`
      : error,
    humanError: parameters
      ? formatHumanError(error, parameters)
      : `Schema validation failed: ${error}`,
  };
}

type CompileOutcome = { validate: ValidateFunction } | { error: unknown };

// Ajv caches only the compiles that succeed; a failure is kept here too, so
// a schema a reading cannot compile is not recompiled on every call.
const compileOutcomes = new WeakMap<
  SchemaReading,
  WeakMap<AnySchemaObject, CompileOutcome>
>();

/**
 * `reading`'s validator for `schema`, compiled once per reading and schema;
 * an async one answers with a Promise no synchronous gate can read, so
 * compiling it is a compile failure.
 */
function compileSync(
  reading: SchemaReading,
  schema: AnySchemaObject
): ValidateFunction {
  let bySchema = compileOutcomes.get(reading);
  if (!bySchema) {
    bySchema = new WeakMap();
    compileOutcomes.set(reading, bySchema);
  }
  const known = bySchema.get(schema);
  if (known) {
    if ('error' in known) throw known.error;
    return known.validate;
  }
  try {
    const validate = reading.compile(schema);
    if (validate.schemaEnv.$async) {
      throw new MetaError('Tool input schema is async and cannot be checked');
    }
    bySchema.set(schema, { validate });
    return validate;
  } catch (error) {
    bySchema.set(schema, { error });
    throw error;
  }
}
interface ValidateToolParametersParams {
  parameters: Record<string, unknown>;
  toolId: string;
  inputSchema?: AnySchemaObject;
  inputZodSchema?: z.ZodTypeAny;
  /**
   * The readings `inputSchema` is checked against, each on its own copy of
   * `parameters`; any accepting reading makes the call valid. Without it the
   * default engine validates `parameters` in place. `inputZodSchema` ignores it.
   */
  schemaReadings?: (schema: AnySchemaObject) => Iterable<SchemaReading>;
}

export function validateToolParameters({
  parameters,
  toolId,
  inputSchema,
  inputZodSchema,
  schemaReadings,
}: ValidateToolParametersParams): {
  isValid: boolean;
  llmError?: string;
  humanError?: string;
  validatedParameters?: Record<string, unknown>;
} {
  // Use Zod validation if inputZodSchema is provided
  if (inputZodSchema) {
    try {
      const parsed = inputZodSchema.safeParse(parameters);

      if (parsed.success) {
        return {
          isValid: true,
          validatedParameters: parsed.data,
        };
      }

      // Map Zod issues to error messages
      const issues = parsed.error.issues.map((issue) => {
        const path = issue.path.length > 0 ? `/${issue.path.join('/')}` : '';
        return `${path} ${issue.message}`;
      });

      const zodMsg = issues.join('\n');
      const guidance = inputSchema && describeParameters(inputSchema, false);

      return {
        isValid: false,
        ...formatRejection(toolId, zodMsg, guidance),
      };
    } catch (error) {
      // Schema compilation/parsing failed - allow execution to proceed
      // and let the server validate the parameters (consistent with AJV path).
      // A tool's schema is fixed for the session, so once per tool is once per schema.
      logWarnOnce(
        `tool-input-schema-skipped:${toolId}`,
        'Tool input schema did not compile; skipped client-side validation',
        { toolId, cause: error }
      );

      return {
        isValid: true,
        validatedParameters: parameters,
      };
    }
  }

  // Fallback to AJV validation (existing path)
  if (!inputSchema) {
    throw new MetaError(
      'Either inputZodSchema or inputSchema must be provided'
    );
  }

  try {
    let compileError: unknown;
    let rejection:
      | { reading: SchemaReading; validate: ValidateFunction }
      | undefined;
    for (const reading of schemaReadings?.(inputSchema) ?? [getAjv()]) {
      let validate: ValidateFunction;
      try {
        validate = compileSync(reading, inputSchema);
      } catch (error) {
        if (schemaReadings) {
          compileError ??= error;
          continue;
        }
        throw error;
      }
      if (validate(schemaReadings ? structuredClone(parameters) : parameters)) {
        return { isValid: true };
      }
      // The first compiled reading names the problem: the policy reading,
      // whose diagnostics match the default gate's and omit the keys it strips.
      rejection ??= { reading, validate };
    }
    if (!rejection) {
      if (compileError !== undefined) throw compileError;
      // No reading at all: nothing refused the call.
      return { isValid: true };
    }

    const { reading, validate } = rejection;
    const errorMessage = reading.errorsText(validate.errors, {
      separator: '\n',
      dataVar: '', // This removes the "data/" prefix
    });
    const guidance = describeParameters(
      inputSchema,
      reading.opts.ignoreKeywordsWithRef
    );

    return {
      isValid: false,
      ...formatRejection(toolId, errorMessage, guidance),
    };
  } catch (error) {
    // Schema compilation failed - this can happen with complex schemas using $ref
    // (e.g., MCP tools with local definitions like "$ref": "#/definitions/inputs")
    // In this case, skip client-side validation and let the MCP server validate

    // $ref resolution failures are expected for such schemas and stay silent.
    // Any other compile failure is the schema's fault, not a crash: the call
    // proceeds, so it is a breadcrumb rather than a Sentry issue.
    const isRefError =
      error instanceof Error &&
      error.message.includes("can't resolve reference");
    if (!isRefError) {
      logWarnOnce(
        `tool-input-schema-skipped:${toolId}`,
        'Tool input schema did not compile; skipped client-side validation',
        { toolId, cause: error }
      );
    }

    // Allow execution to proceed - the server will validate the parameters
    return {
      isValid: true,
      validatedParameters: parameters,
    };
  }
}
