import { createHash } from 'crypto';

import Ajv, { type ErrorObject } from 'ajv';
import addFormats from 'ajv-formats';

import {
  StructuredOutputErrorCode,
  type OutputFormat,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { canonicalJsonStringify } from '@factory/utils/json';

import type {
  StructuredOutputErrorInfo,
  StructuredOutputSchemaValidationResult,
  StructuredOutputValidationResult,
} from './structured-output/types';

// Built on first compilation: the module evaluates on the daemon's ready path.
const compilers: Partial<Record<'strict' | 'lenient', Ajv>> = {};

function getCompiler(rejectUnknownKeywords: boolean): Ajv {
  const key = rejectUnknownKeywords ? 'strict' : 'lenient';
  compilers[key] ??= addFormats(
    new Ajv({
      allErrors: true,
      strict: false,
      strictSchema: rejectUnknownKeywords,
    })
  );
  return compilers[key];
}

type CompiledValidator = ReturnType<Ajv['compile']>;

const validatorCache = new WeakMap<
  Record<string, unknown>,
  CompiledValidator
>();
const strictSchemaValidatorCache = new WeakMap<
  Record<string, unknown>,
  CompiledValidator
>();

type CompiledValidatorResult =
  | { ok: true; validator: CompiledValidator }
  | ({ ok: false } & StructuredOutputErrorInfo);

/** Narrow an unknown JSON value to a non-array object. */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string {
  if (!errors || errors.length === 0) {
    return 'Structured output does not match the requested schema.';
  }

  return errors
    .map((error) => {
      const path = error.instancePath || '/';
      return `${path} ${error.message ?? 'is invalid'}`;
    })
    .join('; ');
}

function getCompiledValidator(
  outputFormat: OutputFormat,
  rejectUnknownKeywords: boolean
): CompiledValidatorResult {
  const compiler = getCompiler(rejectUnknownKeywords);
  const cache = rejectUnknownKeywords
    ? strictSchemaValidatorCache
    : validatorCache;
  try {
    const cached = cache.get(outputFormat.schema);
    if (cached) {
      return { ok: true, validator: cached };
    }
    const validator = compiler.compile(outputFormat.schema);
    cache.set(outputFormat.schema, validator);
    return { ok: true, validator };
  } catch (error) {
    // AJV compilation errors may echo user-provided schema content. Consume
    // the raw error and log only a canned warning.
    void error;
    logWarn('[LLM] Rejected invalid structured output schema');
    return {
      ok: false,
      code: StructuredOutputErrorCode.InvalidSchema,
      message: 'The requested structured output schema is invalid.',
    };
  }
}

/** Compile-check a schema without requiring or validating a candidate value. */
export function validateStructuredOutputSchema(
  outputFormat: OutputFormat,
  options?: { rejectUnknownKeywords?: boolean }
): StructuredOutputSchemaValidationResult {
  const result = getCompiledValidator(
    outputFormat,
    options?.rejectUnknownKeywords === true
  );
  return result.ok ? { ok: true } : result;
}

/** Return an opaque, order-independent identity for a structured-output schema. */
export function getStructuredOutputSchemaFingerprint(
  outputFormat: OutputFormat
): string {
  return createHash('sha256')
    .update(canonicalJsonStringify(outputFormat))
    .digest('hex');
}

export function validateStructuredOutput(
  value: unknown,
  outputFormat: OutputFormat
): StructuredOutputValidationResult {
  if (!isJsonObject(value)) {
    return {
      ok: false,
      code: StructuredOutputErrorCode.InvalidStructuredOutput,
      message: 'Structured output must be a JSON object.',
    };
  }

  const compiled = getCompiledValidator(outputFormat, false);
  if (!compiled.ok) {
    return compiled;
  }

  if (!compiled.validator(value)) {
    const details = compiled.validator.errors ?? undefined;
    return {
      ok: false,
      code: StructuredOutputErrorCode.SchemaValidationFailed,
      message: formatAjvErrors(compiled.validator.errors),
      details,
    };
  }

  return { ok: true, value };
}
