import fs, { type FileHandle } from 'node:fs/promises';

import { logWarn } from '@factory/logging';
import { resolveUserPath } from '@factory/runtime/shell/path-expansion';
import { isRecord } from '@factory/utils/json';

import {
  CONNECTOR_ARRAY_ITEMS,
  CONNECTOR_FILE_ARGUMENT_MAX_BYTES,
  CONNECTOR_FILE_PATH_ARGUMENT_SUFFIX,
} from '@/tools/executors/client/connectors/constants';
import { ConnectorFileArgumentError } from '@/tools/executors/client/connectors/errors';
import type {
  ConnectorFileArgument,
  ConnectorFileReadPolicy,
  ConnectorSchemaPathSegment,
} from '@/tools/executors/client/connectors/types';

// Upstream schemas are nested one level under `input` today; the bound only
// keeps a pathological schema from recursing without end.
const MAX_SCHEMA_DEPTH = 6;
const BASE64_PATTERN = /base-?64/i;
// "plain text, not base64" describes a text field; it must not get a file path.
const NEGATED_BASE64_PATTERN =
  /\b(?:not|no|never|without)\b[^.]{0,20}base-?64/i;
// `encoding: 'base64' | 'utf-8'` style selectors describe the payload, they are not it.
const NON_CONTENT_KEY_PATTERN =
  /(?:encoding|mime|mime_?type|media_?type|content_?type|format)$/i;
const BASE64_FLAG_KEY_PATTERN = /^is_?base_?64$/i;

/** The schema plus each `anyOf` / `oneOf` member it unions over. */
function schemaVariants(
  schema: Record<string, unknown>
): Record<string, unknown>[] {
  const variants = [schema];
  for (const keyword of ['anyOf', 'oneOf']) {
    const members = schema[keyword];
    if (Array.isArray(members)) {
      variants.push(...members.filter(isRecord));
    }
  }
  return variants;
}

function declaresType(schema: Record<string, unknown>, type: string): boolean {
  return schemaVariants(schema).some(
    (variant) =>
      variant.type === type ||
      (Array.isArray(variant.type) && variant.type.includes(type))
  );
}

function isBase64ContentSchema(
  key: string,
  schema: Record<string, unknown>
): boolean {
  if (
    !declaresType(schema, 'string') ||
    NON_CONTENT_KEY_PATTERN.test(key) ||
    schemaVariants(schema).some(
      (variant) => variant.enum !== undefined || variant.const !== undefined
    )
  ) {
    return false;
  }
  // A nullable field (`anyOf: [{type: 'string', ...}, {type: 'null'}]`)
  // carries its encoding metadata on the string member, not the wrapper.
  const candidates = schemaVariants(schema).filter(
    (variant, index) => index === 0 || declaresType(variant, 'string')
  );
  if (
    candidates.some(
      (variant) =>
        variant.contentEncoding === 'base64' || variant.format === 'byte'
    )
  ) {
    return true;
  }
  const descriptions = candidates.flatMap((variant) =>
    typeof variant.description === 'string' ? [variant.description] : []
  );
  if (descriptions.some((text) => NEGATED_BASE64_PATTERN.test(text))) {
    return false;
  }
  return (
    BASE64_PATTERN.test(key) ||
    descriptions.some((text) => BASE64_PATTERN.test(text))
  );
}

/** The client-only path field beside a file argument, e.g. `contentBase64_file_path`. */
function connectorFilePathKey(argument: ConnectorFileArgument): string {
  return `${argument.contentKey}${CONNECTOR_FILE_PATH_ARGUMENT_SUFFIX}`;
}

function fileArgumentId(argument: ConnectorFileArgument): string {
  return [
    ...argument.parentPath.map((segment) =>
      segment === CONNECTOR_ARRAY_ITEMS ? '[]' : `.${segment}`
    ),
    `.${argument.contentKey}`,
  ].join('');
}

function collectFileArguments(
  schema: Record<string, unknown>,
  parentPath: readonly ConnectorSchemaPathSegment[],
  depth: number,
  found: Map<string, ConnectorFileArgument>
): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    return;
  }
  for (const variant of schemaVariants(schema)) {
    const properties = variant.properties;
    if (isRecord(properties)) {
      const base64FlagKey = Object.keys(properties).find((key) => {
        const property = properties[key];
        return (
          BASE64_FLAG_KEY_PATTERN.test(key) &&
          isRecord(property) &&
          declaresType(property, 'boolean')
        );
      });
      for (const [key, property] of Object.entries(properties)) {
        if (
          !isRecord(property) ||
          key.endsWith(CONNECTOR_FILE_PATH_ARGUMENT_SUFFIX)
        ) {
          continue;
        }
        if (isBase64ContentSchema(key, property)) {
          const argument: ConnectorFileArgument = {
            parentPath,
            contentKey: key,
            ...(base64FlagKey ? { base64FlagKey } : {}),
          };
          found.set(fileArgumentId(argument), argument);
          continue;
        }
        collectFileArguments(property, [...parentPath, key], depth + 1, found);
      }
    }
    if (isRecord(variant.items)) {
      collectFileArguments(
        variant.items,
        [...parentPath, CONNECTOR_ARRAY_ITEMS],
        depth + 1,
        found
      );
    }
  }
}

const fileArgumentsBySchema = new WeakMap<object, ConnectorFileArgument[]>();

/**
 * Every argument in a connector tool's input schema that carries file bytes as
 * base64 text, wherever it sits (nested objects, array items, `anyOf`
 * members). Each one can instead be given as a local path in its
 * {@link connectorFilePathKey} sibling, so the model never has to write the bytes itself.
 *
 * Detection reads the schema, not a list of tools, so it covers every
 * connector, including ones added upstream later. It cannot tell a path key
 * this client added from one the connector declared, so callers holding a
 * compiled tool use {@link connectorToolFileArguments} instead.
 */
export function connectorFileArguments(
  schema: unknown
): readonly ConnectorFileArgument[] {
  if (!isRecord(schema)) {
    return [];
  }
  let found = fileArgumentsBySchema.get(schema);
  if (found === undefined) {
    const byId = new Map<string, ConnectorFileArgument>();
    collectFileArguments(schema, [], 0, byId);
    found = [...byId.values()];
    fileArgumentsBySchema.set(schema, found);
  }
  return found;
}

/**
 * The schema nodes at `parentPath`, each one whole: a node's own keywords
 * and its `anyOf` / `oneOf` members are not yet split apart.
 */
function schemaNodesAt(
  schema: Record<string, unknown>,
  parentPath: readonly ConnectorSchemaPathSegment[]
): Record<string, unknown>[] {
  let current = [schema];
  for (const segment of parentPath) {
    const next: Record<string, unknown>[] = [];
    for (const node of current) {
      for (const variant of schemaVariants(node)) {
        const child =
          segment === CONNECTOR_ARRAY_ITEMS
            ? variant.items
            : isRecord(variant.properties)
              ? variant.properties[segment]
              : undefined;
        if (isRecord(child)) {
          next.push(child);
        }
      }
    }
    current = next;
  }
  return current;
}

/** Object schemas reached by walking `parentPath` from `schema`. */
function objectSchemasAt(
  schema: Record<string, unknown>,
  parentPath: readonly ConnectorSchemaPathSegment[]
): Record<string, unknown>[] {
  return schemaNodesAt(schema, parentPath).flatMap(schemaVariants);
}

/**
 * Whether every value `node` accepts must carry `key`: the node requires it
 * itself, or each alternative of one of its `anyOf` / `oneOf` lists does.
 * The node's own keywords apply alongside its members, so they are not an
 * alternative. A `true` alternative accepts anything; `false` accepts nothing.
 */
function schemaRequiresKey(
  node: Record<string, unknown>,
  key: string
): boolean {
  if (Array.isArray(node.required) && node.required.includes(key)) {
    return true;
  }
  return ['anyOf', 'oneOf'].some((keyword) => {
    const alternatives = node[keyword];
    return (
      Array.isArray(alternatives) &&
      alternatives.length > 0 &&
      alternatives.every(
        (alternative) =>
          alternative === false ||
          (isRecord(alternative) && schemaRequiresKey(alternative, key))
      )
    );
  });
}

function filePathPropertySchema(
  argument: ConnectorFileArgument
): Record<string, unknown> {
  const flagNote = argument.base64FlagKey
    ? ` \`${argument.base64FlagKey}\` is set to true for you.`
    : '';
  return {
    type: 'string',
    description:
      `Path to a local file to send as \`${argument.contentKey}\`. Droid reads the file and base64-encodes it, so the bytes never pass through you and cannot be corrupted. ` +
      `Use this instead of \`${argument.contentKey}\` for any file on disk (images, PDFs, archives, binaries); provide one or the other, not both. ` +
      `Absolute, ~-relative, or relative to the working directory; up to ${CONNECTOR_FILE_ARGUMENT_MAX_BYTES / (1024 * 1024)} MB.${flagNote}`,
  };
}

/**
 * The connector schema with a `<field>_file_path` string beside every base64
 * file argument. The content field leaves its object's `required` list, since
 * either form satisfies it; the returned argument is marked
 * `contentRequired` so the executor still demands one of the two. Arguments whose path key the connector already
 * declares are left alone and dropped from the returned list, so the
 * executor never reinterprets a field the connector owns.
 */
export function withConnectorFilePathArguments<
  T extends Record<string, unknown>,
>(schema: T): { schema: T; fileArguments: readonly ConnectorFileArgument[] } {
  const detected = connectorFileArguments(schema);
  if (detected.length === 0) {
    return { schema, fileArguments: [] };
  }
  const augmented = structuredClone(schema);
  const fileArguments: ConnectorFileArgument[] = [];
  for (const argument of detected) {
    const pathKey = connectorFilePathKey(argument);
    const owners = objectSchemasAt(augmented, argument.parentPath).filter(
      (owner) =>
        isRecord(owner.properties) &&
        isRecord(owner.properties[argument.contentKey])
    );
    if (
      owners.length === 0 ||
      owners.some((owner) =>
        Object.hasOwn(owner.properties as Record<string, unknown>, pathKey)
      )
    ) {
      continue;
    }
    // Computed before the owners' `required` lists are rewritten below. A
    // union member that omits the content (a reference-only upload) keeps
    // it optional; shared wrapper keywords do not.
    const contentRequired = schemaNodesAt(augmented, argument.parentPath).every(
      (node) => schemaRequiresKey(node, argument.contentKey)
    );
    for (const owner of owners) {
      const properties = owner.properties as Record<string, unknown>;
      const content = properties[argument.contentKey] as Record<
        string,
        unknown
      >;
      const description =
        typeof content.description === 'string'
          ? `${content.description} `
          : '';
      properties[argument.contentKey] = {
        ...content,
        description: `${description}For a file on disk, pass its path in \`${pathKey}\` instead.`,
      };
      properties[pathKey] = filePathPropertySchema(argument);
      if (Array.isArray(owner.required)) {
        owner.required = owner.required.filter(
          (key) => key !== argument.contentKey
        );
      }
    }
    fileArguments.push(
      contentRequired ? { ...argument, contentRequired } : argument
    );
  }
  return { schema: augmented, fileArguments };
}

/**
 * The file arguments each compiled connector tool accepts paths for, keyed by
 * its input schema object. Tool definitions are copied shallowly on their way
 * to dispatch, so the schema reference is what survives.
 */
const acceptedFileArgumentsBySchema = new WeakMap<
  object,
  readonly ConnectorFileArgument[]
>();

/** Records the file arguments a compiled connector tool's schema accepts paths for. */
export function setConnectorToolFileArguments(
  tool: { inputSchema?: unknown },
  fileArguments: readonly ConnectorFileArgument[]
): void {
  if (isRecord(tool.inputSchema)) {
    acceptedFileArgumentsBySchema.set(tool.inputSchema, fileArguments);
  }
}

/**
 * The file arguments a compiled connector tool accepts paths for: the list
 * recorded when it was compiled, which excludes path keys the connector
 * declares itself. A definition compiled elsewhere falls back to schema
 * detection, which over-reports rather than skipping a local read.
 */
export function connectorToolFileArguments(
  tool: { inputSchema?: unknown } | undefined
): readonly ConnectorFileArgument[] {
  const schema = tool?.inputSchema;
  if (!isRecord(schema)) {
    return [];
  }
  return (
    acceptedFileArgumentsBySchema.get(schema) ?? connectorFileArguments(schema)
  );
}

/** Argument objects reached by walking `parentPath` from `value`. */
function argumentObjectsAt(
  value: unknown,
  parentPath: readonly ConnectorSchemaPathSegment[]
): Record<string, unknown>[] {
  let current: unknown[] = [value];
  for (const segment of parentPath) {
    current = current.flatMap((node) => {
      if (segment === CONNECTOR_ARRAY_ITEMS) {
        return Array.isArray(node) ? node : [];
      }
      return isRecord(node) ? [node[segment]] : [];
    });
  }
  return current.filter(isRecord);
}

/**
 * The local paths a call names in its file path arguments, for the sandbox
 * pre-check. Values that are not non-empty strings are skipped here; the
 * executor rejects them.
 */
export function connectorFilePathValues(
  toolInput: Record<string, unknown>,
  fileArguments: readonly ConnectorFileArgument[]
): string[] {
  return fileArguments.flatMap((argument) =>
    argumentObjectsAt(toolInput, argument.parentPath).flatMap((owner) => {
      const value = owner[connectorFilePathKey(argument)];
      return typeof value === 'string' && value.length > 0 ? [value] : [];
    })
  );
}

const READ_CHUNK_BYTES = 256 * 1024;

/**
 * Up to `limit` bytes of the open file, or null when it holds more. Reading
 * past the stat size catches a file that grows after it was checked.
 */
async function readBounded(
  handle: FileHandle,
  limit: number
): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total <= limit) {
    const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, limit + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) {
      return Buffer.concat(chunks, total);
    }
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
  }
  return null;
}

function overLimitError(
  pathKey: string,
  resolved: string,
  size?: number
): ConnectorFileArgumentError {
  const sizeText = size === undefined ? 'larger than' : `${size} bytes, over`;
  return new ConnectorFileArgumentError(
    `${pathKey}: ${resolved} is ${sizeText} the ${CONNECTOR_FILE_ARGUMENT_MAX_BYTES} byte limit for files sent with one connector call.`,
    { key: pathKey, ...(size === undefined ? {} : { size }) }
  );
}

async function readFileArgument(
  pathKey: string,
  filePath: string,
  workingDirectory: string,
  remainingBytes: number,
  isReadAllowed: ConnectorFileReadPolicy
): Promise<Buffer> {
  const resolved = resolveUserPath(filePath, workingDirectory);
  const cannotRead = (error: unknown) =>
    new ConnectorFileArgumentError(
      `${pathKey}: cannot read ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
      { key: pathKey, cause: error }
    );
  const notAFile = () =>
    new ConnectorFileArgumentError(`${pathKey}: ${resolved} is not a file.`, {
      key: pathKey,
    });
  // Stat before opening: opening a FIFO for reading blocks until a writer appears.
  let stats;
  try {
    stats = await fs.stat(resolved);
  } catch (error) {
    throw cannotRead(error);
  }
  if (!stats.isFile()) {
    throw notAFile();
  }
  if (stats.size > remainingBytes) {
    throw overLimitError(pathKey, resolved, stats.size);
  }
  let handle: FileHandle;
  try {
    handle = await fs.open(resolved, 'r');
  } catch (error) {
    throw cannotRead(error);
  }
  try {
    let opened;
    try {
      opened = await handle.stat();
    } catch (error) {
      throw cannotRead(error);
    }
    if (!opened.isFile()) {
      throw notAFile();
    }
    // Resolve the path again and require that it still names the opened file,
    // then authorize that canonical path. Any symlink swap, at the file or an
    // ancestor, either changes the identity or is judged by its real target.
    let canonical;
    let current;
    try {
      canonical = await fs.realpath(resolved);
      current = await fs.stat(canonical);
    } catch (error) {
      throw cannotRead(error);
    }
    if (current.dev !== opened.dev || current.ino !== opened.ino) {
      throw new ConnectorFileArgumentError(
        `${pathKey}: ${resolved} changed while it was being opened; retry the call.`,
        { key: pathKey }
      );
    }
    if (!isReadAllowed(canonical)) {
      throw new ConnectorFileArgumentError(
        `${pathKey}: the sandbox does not allow reading ${canonical}.`,
        { key: pathKey }
      );
    }
    let bytes;
    try {
      bytes = await readBounded(handle, remainingBytes);
    } catch (error) {
      throw cannotRead(error);
    }
    if (bytes === null) {
      throw overLimitError(pathKey, resolved);
    }
    return bytes;
  } finally {
    // Best effort: a close failure must not replace the read's own outcome.
    await handle.close().catch((error: unknown) => {
      logWarn('Failed to close a connector file argument handle', {
        cause: error,
      });
    });
  }
}

/**
 * Replaces each `<field>_file_path` argument with the file's bytes,
 * base64-encoded, in `<field>` (and sets the sibling `is_base64` flag where
 * the connector has one). Path keys are always removed, set or not, because
 * the connector does not declare them. The input is not modified.
 *
 * Throws {@link ConnectorFileArgumentError}, with model-facing text, when a path
 * cannot be read, names a non-file, is denied by `isReadAllowed`, collides
 * with inline content, omits both forms of required content, or pushes the
 * call over {@link CONNECTOR_FILE_ARGUMENT_MAX_BYTES}.
 */
export async function resolveConnectorFileArguments(
  toolArguments: Record<string, unknown>,
  fileArguments: readonly ConnectorFileArgument[],
  workingDirectory: string,
  isReadAllowed: ConnectorFileReadPolicy
): Promise<Record<string, unknown>> {
  if (fileArguments.length === 0) {
    return toolArguments;
  }
  const resolved = structuredClone(toolArguments);
  let remainingBytes = CONNECTOR_FILE_ARGUMENT_MAX_BYTES;
  for (const argument of fileArguments) {
    for (const owner of argumentObjectsAt(resolved, argument.parentPath)) {
      const pathKey = connectorFilePathKey(argument);
      const filePath = owner[pathKey];
      delete owner[pathKey];
      if (filePath === null || filePath === undefined) {
        // Upstream required the key itself; a null value stays the
        // connector's to judge.
        if (
          argument.contentRequired &&
          !Object.hasOwn(owner, argument.contentKey)
        ) {
          throw new ConnectorFileArgumentError(
            `Provide ${argument.contentKey} or ${pathKey}.`,
            { key: pathKey }
          );
        }
        continue;
      }
      if (typeof filePath !== 'string' || filePath.trim().length === 0) {
        throw new ConnectorFileArgumentError(
          `${pathKey} must be a file path string.`,
          { key: pathKey }
        );
      }
      const inline = owner[argument.contentKey];
      if (inline !== undefined && inline !== null && inline !== '') {
        throw new ConnectorFileArgumentError(
          `Provide either ${argument.contentKey} or ${pathKey}, not both.`,
          { key: pathKey }
        );
      }
      const bytes = await readFileArgument(
        pathKey,
        filePath,
        workingDirectory,
        remainingBytes,
        isReadAllowed
      );
      remainingBytes -= bytes.length;
      owner[argument.contentKey] = bytes.toString('base64');
      if (argument.base64FlagKey) {
        owner[argument.base64FlagKey] = true;
      }
    }
  }
  return resolved;
}
