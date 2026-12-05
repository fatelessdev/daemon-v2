/**
 * Prepares zod schemas for the documentation generators (zod-to-json-schema
 * for the protocol manifest and the CLI tool catalog, zod-to-openapi for
 * Prem and admin-backend routes).
 *
 * A `.catch()` fallback lets a reader accept a value added later, but the
 * generators mishandle it: zod-to-json-schema marks the field optional
 * because a catch accepts a missing value, and zod-to-openapi 7 cannot
 * convert it at all. Producers always send the field, so the document
 * describes the schema the catch wraps.
 */
import type { z } from 'zod';

// The helpers below recurse through `withoutCatch`, which is declared last;
// passing it in keeps the declarations in order.
type Recurse = (schema: z.ZodTypeAny) => z.ZodTypeAny;

const documented = new WeakMap<z.ZodTypeAny, z.ZodTypeAny>();

/**
 * Whether `value` is a zod schema, from any copy of zod: checked by shape,
 * since `instanceof` fails across copies.
 */
export function isZodSchema(value: unknown): value is z.ZodTypeAny {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_def' in value &&
    'safeParse' in value &&
    typeof value.safeParse === 'function'
  );
}

// Builds with the schema's own class, so schemas from another zod copy keep
// their class.
function rebuild(
  schema: z.ZodTypeAny,
  def: Record<string, unknown>
): z.ZodTypeAny {
  const Schema = schema.constructor as new (
    fields: Record<string, unknown>
  ) => z.ZodTypeAny;
  return new Schema(def);
}

function withChildren(
  schema: z.ZodTypeAny,
  keys: readonly string[],
  recurse: Recurse
): z.ZodTypeAny {
  const def: Record<string, unknown> = schema._def;
  const changes: Record<string, unknown> = {};
  for (const key of keys) {
    const child = def[key];
    if (isZodSchema(child)) {
      const next = recurse(child);
      if (next !== child) changes[key] = next;
    } else if (Array.isArray(child)) {
      const next = child.map((item: unknown) =>
        isZodSchema(item) ? recurse(item) : item
      );
      if (next.some((item, index) => item !== child[index])) {
        changes[key] = next;
      }
    }
  }
  return Object.keys(changes).length === 0
    ? schema
    : rebuild(schema, { ...def, ...changes });
}

type Docs = Record<string, unknown> | undefined;

/**
 * The object's OpenAPI metadata with the parent it was `.extend()`ed from
 * rewritten too: zod-to-openapi walks that parent, kept in
 * `_internal.extendedFrom`, when it documents the object as the parent's
 * component plus the added fields.
 */
function openapiWithoutCatch(openapi: Docs, recurse: Recurse): Docs {
  const internal = openapi?._internal as Docs;
  const extendedFrom = internal?.extendedFrom as Docs;
  const parent = extendedFrom?.schema;
  if (!isZodSchema(parent)) return openapi;
  const next = recurse(parent);
  if (next === parent) return openapi;
  return {
    ...openapi,
    _internal: { ...internal, extendedFrom: { ...extendedFrom, schema: next } },
  };
}

function objectWithoutCatch(
  schema: z.ZodTypeAny,
  recurse: Recurse
): z.ZodTypeAny {
  const def: Record<string, unknown> = schema._def;
  const shape = (def.shape as () => Record<string, z.ZodTypeAny>)();
  const entries = Object.entries(shape).map(
    ([key, value]) => [key, recurse(value)] as const
  );
  const catchall = def.catchall;
  const nextCatchall = isZodSchema(catchall) ? recurse(catchall) : catchall;
  const openapi = def.openapi as Docs;
  const nextOpenapi = openapiWithoutCatch(openapi, recurse);
  if (
    nextCatchall === catchall &&
    nextOpenapi === openapi &&
    entries.every(([key, value]) => value === shape[key])
  ) {
    return schema;
  }
  const nextShape = Object.fromEntries(entries);
  return rebuild(schema, {
    ...def,
    shape: () => nextShape,
    catchall: nextCatchall,
    openapi: nextOpenapi,
  });
}

function discriminatedUnionWithoutCatch(
  schema: z.ZodTypeAny,
  recurse: Recurse
): z.ZodTypeAny {
  const def: Record<string, unknown> = schema._def;
  const options = def.options as z.ZodTypeAny[];
  const next = options.map(recurse);
  if (next.every((option, index) => option === options[index])) {
    return schema;
  }
  const optionsMap = def.optionsMap as Map<unknown, z.ZodTypeAny>;
  return rebuild(schema, {
    ...def,
    options: next,
    optionsMap: new Map(
      [...optionsMap].map(([value, option]) => [
        value,
        next[options.indexOf(option)] ?? option,
      ])
    ),
  });
}

function mergeDocs(inner: Docs, outer: Docs): Docs {
  return inner || outer ? { ...inner, ...outer } : undefined;
}

/**
 * `inner` with the documentation attached to the catch that wrapped it: a
 * `.describe()` text, or `.openapi()` metadata such as the registered
 * component name, which the generators read from the outermost schema.
 */
function withCatchDocs(
  catchDef: Record<string, unknown>,
  inner: z.ZodTypeAny
): z.ZodTypeAny {
  const outer = catchDef.openapi as Docs;
  if (catchDef.description === undefined && outer === undefined) return inner;
  const innerDef: Record<string, unknown> = inner._def;
  const current = innerDef.openapi as Docs;
  const openapi = outer
    ? {
        ...current,
        ...outer,
        _internal: mergeDocs(
          current?._internal as Docs,
          outer._internal as Docs
        ),
        metadata: mergeDocs(current?.metadata as Docs, outer.metadata as Docs),
      }
    : current;
  return rebuild(inner, {
    ...innerDef,
    description: catchDef.description ?? innerDef.description,
    openapi,
  });
}

// Schema-valued `_def` keys per type name. Matched by name, not class, so
// schemas from another zod copy are handled too.
const CHILD_KEYS: Record<string, readonly string[]> = {
  ZodOptional: ['innerType'],
  ZodNullable: ['innerType'],
  ZodDefault: ['innerType'],
  ZodReadonly: ['innerType'],
  ZodBranded: ['type'],
  ZodPromise: ['type'],
  ZodArray: ['type'],
  ZodSet: ['valueType'],
  ZodRecord: ['keyType', 'valueType'],
  ZodMap: ['keyType', 'valueType'],
  ZodTuple: ['items', 'rest'],
  ZodUnion: ['options'],
  ZodIntersection: ['left', 'right'],
  ZodPipeline: ['in', 'out'],
  ZodEffects: ['schema'],
};

function rewrite(schema: z.ZodTypeAny, recurse: Recurse): z.ZodTypeAny {
  const def: Record<string, unknown> = schema._def;
  switch (def.typeName) {
    case 'ZodCatch':
      return withCatchDocs(def, recurse(def.innerType as z.ZodTypeAny));
    case 'ZodObject':
      return objectWithoutCatch(schema, recurse);
    case 'ZodDiscriminatedUnion':
      return discriminatedUnionWithoutCatch(schema, recurse);
    case 'ZodLazy': {
      const getter = def.getter as () => z.ZodTypeAny;
      return rebuild(schema, { ...def, getter: () => recurse(getter()) });
    }
    default: {
      const keys = CHILD_KEYS[String(def.typeName)];
      return keys ? withChildren(schema, keys, recurse) : schema;
    }
  }
}

/**
 * `schema` with every `.catch()` replaced by the schema it wraps, so a field
 * whose fallback wraps a required schema stays required in generated
 * documents. A rebuilt schema keeps its `.openapi()` metadata, so a
 * registered component keeps its name and refs to it still resolve. Subtrees
 * without a catch keep their identity, except a lazy schema, which is always
 * rebuilt because its getter runs only when the schema is used.
 */
export function withoutCatch(schema: z.ZodTypeAny): z.ZodTypeAny {
  const cached = documented.get(schema);
  if (cached) return cached;
  const result = rewrite(schema, withoutCatch);
  documented.set(schema, result);
  return result;
}

/**
 * Whether a generated document should mark a field with `schema` optional:
 * whether the schema accepts `undefined` once every `.catch()` is replaced
 * by the schema it wraps. A caught field the producer always sends stays
 * required under any composition, and preprocessing still counts.
 */
export function isOptionalInDocs(schema: z.ZodTypeAny): boolean {
  return withoutCatch(schema).safeParse(undefined).success;
}
