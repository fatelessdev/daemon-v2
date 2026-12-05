/**
 * Sanitizes JSON Schema for LLM tool parameters by stripping keywords
 * that many LLM providers (Kimi/Fireworks, etc.) reject.
 *
 * Unlike the Gemini-specific converter, this preserves standard JSON Schema
 * structure and only removes problematic keywords:
 * - `default` - rejected by Kimi/Fireworks
 * - `not` - rejected by Kimi/Fireworks
 * - `$ref`, `$defs`, `definitions` - unresolvable by most LLM APIs
 * - `examples` - rejected by multiple providers
 * - `if`, `then`, `else` - conditional schemas not supported
 * - `dependentRequired`, `dependentSchemas` - not supported
 * - `unevaluatedProperties`, `unevaluatedItems` - not supported
 * - `contentEncoding`, `contentMediaType`, `contentSchema` - not supported
 *
 * Note: `$schema`, `$id`, `$comment` are NOT stripped here because they are
 * harmless for OpenAI/Fireworks and stripping them would change request bodies
 * for all built-in tools. They are already stripped by the Gemini-specific converter.
 *
 * With `restricted: true` it also rewrites what endpoints that validate a
 * restricted subset (Moonshot/Kimi) reject:
 * - A non-empty `enum` without `type` gets one from its values.
 * - A tuple (`prefixItems`, or draft-07 array `items`) becomes one `items`
 *   union of its positions and tail, `items: {}` when the tail is open, and
 *   `maxItems` when it is closed by `false` or by a `maxItems` within the
 *   positions (pydantic's `tuple[int, int]`).
 * - `oneOf` becomes `anyOf`, since widened alternatives may overlap.
 * These rewrites only widen what a schema accepts.
 */

const UNSUPPORTED_KEYWORDS = new Set([
  'default',
  'not',
  '$ref',
  '$defs',
  'definitions',
  'examples',
  'if',
  'then',
  'else',
  'dependentRequired',
  'dependentSchemas',
  'unevaluatedProperties',
  'unevaluatedItems',
  'contentEncoding',
  'contentMediaType',
  'contentSchema',
]);

function isSchemaObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonValueType(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

/**
 * Type an untyped `enum`: one type, a nullable `[type, "null"]` pair,
 * or, when the values mix other types, one typed enum per type under
 * `anyOf` (or under `allOf` when the node is already a union).
 */
function typeEnum(result: Record<string, unknown>, values: unknown[]) {
  const valuesByType = Map.groupBy(values, jsonValueType);
  const types = [...valuesByType.keys()];
  const nonNullTypes = types.filter((type) => type !== 'null');
  if (types.length === 1) {
    result.type = types[0];
  } else if (types.length === 2 && nonNullTypes.length === 1) {
    result.type = [nonNullTypes[0], 'null'];
  } else {
    const typedEnums = [...valuesByType].map(([type, typeValues]) => ({
      type,
      enum: typeValues,
      ...(type === 'array' ? { items: {} } : {}),
    }));
    delete result.enum;
    if (result.anyOf === undefined) {
      result.anyOf = typedEnums;
    } else {
      const allOf = Array.isArray(result.allOf) ? result.allOf : [];
      result.allOf = [...allOf, { anyOf: typedEnums }];
    }
  }
}

/**
 * Rewrite a tuple into the restricted subset. Dialects before 2020-12 ignore
 * `prefixItems`, so there it is dropped rather than lowered.
 */
function lowerTuple(
  schema: Record<string, unknown>,
  legacyTuples: boolean
): Record<string, unknown> {
  if (legacyTuples && 'prefixItems' in schema) {
    const { prefixItems: _ignored, ...rest } = schema;
    return lowerTuple(rest, legacyTuples);
  }
  const isPrefixTuple = Array.isArray(schema.prefixItems);
  const tuple = isPrefixTuple ? schema.prefixItems : schema.items;
  if (!Array.isArray(tuple)) return schema;

  const tail = isPrefixTuple ? schema.items : schema.additionalItems;
  const {
    prefixItems: _prefixItems,
    additionalItems: _additionalItems,
    ...rest
  } = schema;
  const maxItems =
    typeof schema.maxItems === 'number' ? schema.maxItems : Infinity;
  if (tail === false || maxItems <= tuple.length) {
    return {
      ...rest,
      items: tuple,
      maxItems: Math.min(maxItems, tuple.length),
    };
  }
  if (isSchemaObject(tail) && Object.keys(tail).length > 0) {
    return { ...rest, items: [...tuple, tail] };
  }
  return { ...rest, items: {} };
}

function isNeverUnionBranch(schema: unknown): boolean {
  if (!isSchemaObject(schema) || !('not' in schema)) return false;

  return (
    schema.not === true ||
    (isSchemaObject(schema.not) && Object.keys(schema.not).length === 0)
  );
}

interface MergeSingleUnionBranchOptions {
  result: Record<string, unknown>;
  source: Record<string, unknown>;
  unionKey: 'anyOf' | 'oneOf';
  branch: unknown;
}

function mergeSingleUnionBranch({
  result,
  source,
  unionKey,
  branch,
}: MergeSingleUnionBranchOptions): boolean {
  if (branch === true) return true;
  if (!isSchemaObject(branch)) return false;

  if (
    Object.keys(branch).some(
      (key) =>
        key !== unionKey && key in source && !UNSUPPORTED_KEYWORDS.has(key)
    )
  ) {
    return false;
  }

  for (const [key, value] of Object.entries(branch)) {
    if (!(key in result)) {
      result[key] = value;
    }
  }
  return true;
}

const PRE_2020_12_DIALECT = /\/(?:draft-0[3-7]|draft\/2019-09)\//;

export function sanitizeJsonSchemaForLLM(
  schema: unknown,
  options: { restricted?: boolean; legacyTuples?: boolean } = {}
): unknown {
  if (schema === null || schema === undefined || typeof schema === 'boolean') {
    return schema;
  }

  if (typeof schema !== 'object') {
    return schema;
  }

  if (Array.isArray(schema)) {
    return schema.map((value) => sanitizeJsonSchemaForLLM(value, options));
  }

  const source = schema as Record<string, unknown>;
  // A `$schema` sets the dialect for the resource it starts.
  const nodeOptions =
    typeof source.$schema === 'string'
      ? { ...options, legacyTuples: PRE_2020_12_DIALECT.test(source.$schema) }
      : options;
  const sanitize = (value: unknown) =>
    sanitizeJsonSchemaForLLM(value, nodeOptions);
  const schemaObj = options.restricted
    ? lowerTuple(source, nodeOptions.legacyTuples === true)
    : source;
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(schemaObj)) {
    if (UNSUPPORTED_KEYWORDS.has(key)) {
      continue;
    }

    if (
      key === 'properties' &&
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    ) {
      const props: Record<string, unknown> = {};
      for (const [propKey, propValue] of Object.entries(
        value as Record<string, unknown>
      )) {
        props[propKey] = sanitize(propValue);
      }
      result[key] = props;
    } else if (key === 'items') {
      // Normalize tuple-style `items` (array of schemas) into an `anyOf`
      // union schema. OpenAI rejects tuple items outright with
      // "[...] is not of type 'object', 'boolean'".
      if (Array.isArray(value)) {
        const sanitizedTuple = value.map(sanitize);
        if (sanitizedTuple.length === 1) {
          result[key] = sanitizedTuple[0];
        } else if (sanitizedTuple.length > 1) {
          result[key] = { anyOf: sanitizedTuple };
        } else {
          // Empty tuple — fall back to a permissive item schema.
          result[key] = {};
        }
      } else {
        result[key] = sanitize(value);
      }
    } else if ((key === 'anyOf' || key === 'oneOf') && Array.isArray(value)) {
      const possibleBranches = value.filter(
        (branch) => !isNeverUnionBranch(branch)
      );
      const branches = possibleBranches.map(sanitize);
      const removedNeverBranch = possibleBranches.length !== value.length;

      if (
        !removedNeverBranch ||
        branches.length !== 1 ||
        !mergeSingleUnionBranch({
          result,
          source: schemaObj,
          unionKey: key,
          branch: branches[0],
        })
      ) {
        // Lowering widens branches until they may overlap, which `oneOf`
        // would then reject; `anyOf` keeps every value the source accepted.
        const unionKey =
          options.restricted && key === 'oneOf' && !('anyOf' in schemaObj)
            ? 'anyOf'
            : key;
        result[unionKey] = branches;
      }
    } else if (key === 'allOf' && Array.isArray(value)) {
      result[key] = value.map(sanitize);
    } else if (
      key === 'additionalProperties' &&
      typeof value === 'object' &&
      value !== null
    ) {
      result[key] = sanitize(value);
    } else {
      result[key] = value;
    }
  }

  // Infer type when missing but can be determined from structure. In the
  // restricted subset the enum decides: `items` or `properties` beside it
  // constrain only values of their own type.
  if (!('type' in result)) {
    if (
      options.restricted &&
      Array.isArray(result.enum) &&
      result.enum.length > 0
    ) {
      typeEnum(result, result.enum);
    } else if (result.properties) {
      result.type = 'object';
    } else if (result.items) {
      result.type = 'array';
    } else if (result.enum) {
      result.type = 'string';
    }
  }

  // Backfill missing `items` when this is an array schema. OpenAI rejects
  // array schemas without `items` with "array schema missing items".
  if (result.type === 'array' && !('items' in result)) {
    result.items = {};
  }

  return result;
}

/**
 * Shape a sanitized schema for an OpenAI strict function: every property is
 * required, objects close over `additionalProperties: false`, and `$schema`
 * (kept by the sanitizer for non-strict tools) goes. Strict mode has no
 * other way to express "absent", so optional fields must already be
 * nullable in the source schema.
 */
export function toStrictJsonSchemaForLLM(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(toStrictJsonSchemaForLLM);
  }
  if (!isSchemaObject(schema)) {
    return schema;
  }

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema') {
      continue;
    }
    // Property names are not keywords; a property called `$schema` stays.
    result[key] =
      key === 'properties' && isSchemaObject(value)
        ? Object.fromEntries(
            Object.entries(value).map(([name, property]) => [
              name,
              toStrictJsonSchemaForLLM(property),
            ])
          )
        : toStrictJsonSchemaForLLM(value);
  }
  if (isSchemaObject(result.properties)) {
    result.required = Object.keys(result.properties);
    result.additionalProperties = false;
  }
  return result;
}
