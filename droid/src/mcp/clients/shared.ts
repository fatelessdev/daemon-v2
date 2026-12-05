import {
  addFormats,
  Ajv,
  AjvJsonSchemaValidator,
} from '@modelcontextprotocol/client/validators/ajv';
import AjvDraft07, { MissingRefError } from 'ajv';
import Ajv2019 from 'ajv/dist/2019';
import Ajv2020 from 'ajv/dist/2020';
import { formatNames, fullFormats } from 'ajv-formats/dist/formats';

import { TOOL_INPUT_SCHEMA_POLICY } from '@factory/droid-core/tools/utils';
import { MetaError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';
import { isRecord } from '@factory/utils/json';

import { McpClient } from '@/mcp/clients/McpClient';
import {
  MCP_INPUT_REQUIRED_MAX_ROUNDS,
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_SERVER_CONNECT_TIMEOUT_MS,
  MCP_STDIO_PROTOCOL_PROBE_TIMEOUT_MS,
} from '@/mcp/constants';
import {
  McpEraNegotiation,
  McpProbeTransport,
  McpSchemaRole,
} from '@/mcp/enums';
import { McpServerConnectTimeoutError } from '@/mcp/errors';
import type { ILogger, McpEraPlan } from '@/mcp/types';
import { getMcpClientInfo } from '@/mcp/utils';

import type { SchemaReading } from '@factory/droid-core/tools/utils';
import type {
  Client,
  ConnectOptions,
  Implementation,
  JsonSchemaType,
  jsonSchemaValidator,
  ProtocolEra,
  Transport,
} from '@modelcontextprotocol/client';
import type { Options, AnySchemaObject, FormatDefinition } from 'ajv';
import type AjvCore from 'ajv/dist/core';

/**
 * One server connect's time budget, shared by every era attempt, so a
 * fallback or rescue never starts a fresh full timeout. By default the clock
 * starts with the first claim (the first attempt); a stdio probe only peeks,
 * so it runs before the clock and the session still gets the whole timeout.
 * A caller deadline (epoch ms) replaces the clock and bounds the probe too.
 */
export class McpConnectBudget {
  private deadline: number | undefined;

  private readonly callerDeadline: boolean;

  constructor(
    private readonly serverName: string,
    private readonly timeoutMs: number,
    deadline?: number
  ) {
    this.deadline = deadline;
    this.callerDeadline = deadline !== undefined;
  }

  /** The ms left, without starting the clock. */
  peekRemainingMs(): number {
    return this.deadline === undefined
      ? this.timeoutMs
      : Math.max(0, this.deadline - Date.now());
  }

  /**
   * {@link peekRemainingMs}, throwing the connect timeout instead of
   * returning nothing left.
   */
  peekRequiredMs(): number {
    const remaining = this.peekRemainingMs();
    if (remaining <= 0) {
      throw new McpServerConnectTimeoutError(this.serverName, this.timeoutMs);
    }
    return remaining;
  }

  /**
   * Runs an interactive authorization off the clock: a started clock's
   * deadline moves out by the time `wait` took, so the network time already
   * spent stays spent and a browser wait never spends the budget. A caller
   * deadline is absolute and keeps running.
   */
  async excludingWait<T>(wait: () => Promise<T>): Promise<T> {
    const pausedAt = this.callerDeadline ? undefined : this.deadline;
    if (pausedAt === undefined) {
      return await wait();
    }
    const startedAt = Date.now();
    try {
      return await wait();
    } finally {
      this.deadline = pausedAt + (Date.now() - startedAt);
    }
  }

  /**
   * The ms left for an attempt, starting the clock; throws the connect
   * timeout instead of starting an attempt with nothing left.
   */
  claimRemainingMs(): number {
    // One clock read: the first claim must get the whole timeout even when
    // the clock ticks during the call.
    const now = Date.now();
    this.deadline ??= now + this.timeoutMs;
    const remaining = this.deadline - now;
    if (remaining <= 0) {
      throw new McpServerConnectTimeoutError(this.serverName, this.timeoutMs);
    }
    return remaining;
  }
}

/** Identifies timeout failures that callers should preserve instead of wrapping. */
export function isMcpServerConnectTimeoutError(
  error: unknown
): error is MetaError {
  return error instanceof McpServerConnectTimeoutError;
}

/**
 * Applies the CLI startup budget to an MCP initialization handshake and tears
 * down a partially opened connection instead of relying on the SDK's general
 * request timeout. An abort of `signal` abandons the handshake the same way,
 * rejecting with the abort reason.
 *
 * Use for every transport whose `Client.connect` can wait on server input.
 */
export async function connectClientWithTimeout({
  client,
  transport,
  serverName,
  timeoutMs = MCP_SERVER_CONNECT_TIMEOUT_MS,
  connectOptions,
  signal,
}: {
  client: Client;
  transport: Transport;
  serverName: string;
  timeoutMs?: number;
  connectOptions?: ConnectOptions;
  signal?: AbortSignal;
}): Promise<void> {
  signal?.throwIfAborted();
  const connectAbort = new AbortController();
  let onAbort: (() => void) | undefined;
  let abandon!: (reason: unknown) => void;
  const abandoned = new Promise<{ reason: unknown }>((resolve) => {
    abandon = (reason) => resolve({ reason });
  });
  const timeoutHandle = setTimeout(
    () => abandon(new McpServerConnectTimeoutError(serverName, timeoutMs)),
    timeoutMs
  );
  if (signal) {
    onAbort = () => abandon(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  }

  let outcome: { reason: unknown } | undefined;
  try {
    outcome = await Promise.race([
      client
        .connect(transport, { ...connectOptions, signal: connectAbort.signal })
        .then(() => undefined),
      abandoned,
    ]);
  } finally {
    clearTimeout(timeoutHandle);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
  if (!outcome) return;

  connectAbort.abort(outcome.reason);
  // Cleanup is best-effort because the timeout or abort remains the canonical
  // startup failure reported to the caller.
  void transport.close().catch(() => {});
  void client.close().catch(() => {});
  throw outcome.reason;
}

function createLegacyOutputSchemaEngine(): AjvJsonSchemaValidator {
  const ajv = new Ajv({
    strict: false,
    validateFormats: true,
    validateSchema: false,
    allErrors: true,
  });
  addFormats(ajv);
  return new AjvJsonSchemaValidator(ajv);
}

/**
 * The validator for tool output schemas on a connection whose era
 * `getEra` reports. 2025-era connections keep the draft-07 engine the
 * previous SDK used, so a legacy server's schemas compile and validate
 * exactly as before; 2026-07-28 connections use the SDK default, which
 * follows the spec's JSON Schema 2020-12 default and honors a declared
 * `$schema`.
 *
 * Every schema object compiles on an engine of its own. An AJV engine
 * resolves a schema by its `$id` before compiling, so a shared engine would
 * validate one server's output against another server's (or a refreshed
 * listing's) schema with the same `$id`. Engines are keyed weakly
 * by schema object: a definition the SDK compiles on every call reuses its
 * engine, and a replaced listing's engines are released with its schemas.
 */
export function createMcpOutputSchemaValidator(
  getEra: () => ProtocolEra | undefined
): jsonSchemaValidator {
  const engines = {
    legacy: new WeakMap<JsonSchemaType, AjvJsonSchemaValidator>(),
    modern: new WeakMap<JsonSchemaType, AjvJsonSchemaValidator>(),
  };
  return {
    getValidator: (schema) => {
      const isModern = getEra() === 'modern';
      const bySchema = isModern ? engines.modern : engines.legacy;
      let engine = bySchema.get(schema);
      if (!engine) {
        engine = isModern
          ? new AjvJsonSchemaValidator()
          : createLegacyOutputSchemaEngine();
        bySchema.set(schema, engine);
      }
      return engine.getValidator(schema);
    },
  };
}

/**
 * A JSON Schema dialect the input readings know: an engine, and the keywords
 * it installs beyond the dialect, removed as extensions the server may use.
 */
interface InputDialect {
  Engine: typeof AjvCore;
  options?: Options;
  without?: string[];
}

const DRAFT_07: InputDialect = {
  Engine: AjvDraft07,
  // `logger: false`: Ajv would log the deprecated option and ignored siblings.
  options: { ignoreKeywordsWithRef: true, logger: false },
};
// Ajv's `then` and `else` still type-check their value without `if`.
const DRAFT_06 = { ...DRAFT_07, without: ['if', 'then', 'else'] };
// Each modern class also installs the other's dynamic pair and `dependencies`.
const DRAFT_2019: InputDialect = {
  Engine: Ajv2019,
  without: ['$dynamicRef', '$dynamicAnchor', 'dependencies'],
};
const DRAFT_2020: InputDialect = {
  Engine: Ajv2020,
  without: ['$recursiveRef', '$recursiveAnchor', 'dependencies'],
};

// A Map: a declared `$schema` such as `constructor` must miss, not inherit.
const INPUT_DIALECTS = new Map<string, InputDialect>([
  ['https://json-schema.org/draft/2020-12/schema', DRAFT_2020],
  ['https://json-schema.org/draft/2019-09/schema', DRAFT_2019],
  ['https://json-schema.org/draft-07/schema', DRAFT_07],
  ['https://json-schema.org/draft-06/schema', DRAFT_06],
]);

/**
 * The format-subset budget, counted before equivalent dialects and policy
 * modes are collapsed so that optimization cannot narrow an existing waiver.
 * Past this bound, only the subsuming {@link UNCHECKED} readings are needed.
 * Format subsets share a compile; this bounds validation work, not compiles.
 */
const MAX_INPUT_READINGS = 48;

const KNOWN_FORMATS = new Set<string>(formatNames);
/**
 * The keywords under which a format left unchecked can refuse a call the
 * checked format accepts, so the formats they reach are read in subsets.
 * Under `not`, `oneOf` and `if` it selects the other outcome. Under
 * `contains` it matches more items, counted against `maxContains`, and ends
 * the search at an earlier item. Under `anyOf` it passes an earlier branch,
 * and draft-07 then skips a later one whose `removeAdditional` or
 * `useDefaults` the policy readings needed. Every other keyword only accepts
 * more, so annotating a format none of these reaches accepts whatever
 * asserting it would.
 */
const BRANCH_KEYWORDS = new Set(['not', 'oneOf', 'anyOf', 'if', 'contains']);
/**
 * The roles of a schema keyword's value: data; a map whose keys name
 * properties; the definitions a reference alone reads; else a schema, an
 * array of them or (`dependencies`, `items`) either, which an extension's
 * object is read as too, planning more readings at most.
 */
const DATA_KEYWORDS = new Set([
  'enum',
  'const',
  'default',
  'examples',
  'dependentRequired',
]);
const NAME_MAPS = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
]);
const DEFINITIONS = new Set(['definitions', '$defs']);
// Vocabulary differences from draft-07. anyOf also differs when collecting
// evaluated properties makes a modern engine run more mutating branches.
const DIALECT_KEYWORDS = new Set([
  'dependencies',
  'dependentRequired',
  'dependentSchemas',
  'unevaluatedProperties',
  'unevaluatedItems',
  'minContains',
  'maxContains',
]);
/**
 * The keywords that check the instance itself rather than its parts alone:
 * in-place applicators (the branch keywords among them) and whole-value
 * comparisons.
 */
const IN_PLACE_KEYWORDS = [
  ...BRANCH_KEYWORDS,
  'allOf',
  'then',
  'else',
  '$ref',
  '$dynamicRef',
  '$recursiveRef',
  'dependentSchemas',
  'dependencies',
  'patternProperties',
  'enum',
  'const',
];

/**
 * One step of {@link scanSchema}'s walk: a value, the role it is read in,
 * whether a {@link BRANCH_KEYWORDS} keyword reaches it, and the root
 * property whose value is being checked, if any.
 */
interface SchemaVisit {
  node: unknown;
  role: McpSchemaRole;
  underBranch: boolean;
  rootProperty?: string;
}

/**
 * The value a local JSON pointer `$ref` names in `root`, resolved as Ajv
 * does: `#/` is the root too (vocabularies/core/ref.ts), and each segment is
 * percent-decoded, then unescaped (compile/util.ts `unescapeFragment`);
 * undefined for any other reference, or one naming nothing.
 */
function pointerTarget(root: object, ref: unknown): unknown {
  if (ref === '#' || ref === '#/') return root;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined;
  try {
    return ref
      .slice(2)
      .split('/')
      .reduce<unknown>((target, part) => {
        if (typeof target !== 'object' || target === null) return undefined;
        const key = decodeURIComponent(part).replaceAll('~1', '/');
        return Reflect.get(target, key.replaceAll('~0', '~'));
      }, root);
  } catch {
    // A bad percent-encoding names nothing.
    return undefined;
  }
}

/**
 * Whether the role of every object in `root` is known without the compiler:
 * no object has an anchor or a dynamic reference (resolved by name at compile
 * or run time) or a `$id` below the root (scoping the pointers under it), and
 * every `$ref` is a local pointer naming something, so the reference targets
 * are exactly what the pointers name.
 */
function rolesCertain(root: Readonly<Record<string, unknown>>): boolean {
  const seen = new WeakSet<object>();
  const certain = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.every(certain);
    if (!isRecord(node) || seen.has(node)) return true;
    seen.add(node);
    if ('$anchor' in node || '$dynamicAnchor' in node) return false;
    if ('$recursiveAnchor' in node || '$recursiveRef' in node) return false;
    if ('$dynamicRef' in node || (node !== root && '$id' in node)) return false;
    const target = '$ref' in node ? pointerTarget(root, node.$ref) : root;
    return target !== undefined && Object.values(node).every(certain);
  };
  return certain(root);
}

/** The keywords a copy loses from one object, given whether it is the root. */
type Removed = (
  node: Readonly<Record<string, unknown>>,
  root: boolean
) => string[];

/**
 * The keywords Ajv reads in a `$ref` object before `ignoreKeywordsWithRef`
 * stops it, at the values it reads them, so that a value it ignores (such as
 * `$anchor: false`) stays a reference target: ajv/lib/compile/validate/
 * dataType.ts:23-35, compile/resolve.ts:106 (root `$id`: base URI), :132-137,
 * validate/index.ts:184.
 */
const REF_SIBLINGS: Removed = (node, root) => {
  if (typeof node.$ref !== 'string') return [];
  const keywords: string[] = [];
  if (node.type) keywords.push('type');
  if ('nullable' in node) keywords.push('nullable');
  if (!root && typeof node.$id === 'string') keywords.push('$id');
  if (typeof node.$anchor === 'string') keywords.push('$anchor');
  if (typeof node.$dynamicAnchor === 'string') keywords.push('$dynamicAnchor');
  if (node.$async) keywords.push('$async');
  return keywords;
};
/** OpenAPI's `nullable`, which Ajv folds into `type` outside any handler. */
const NULLABLE: Removed = (node) => ('nullable' in node ? ['nullable'] : []);
/**
 * Stands for the only copy an opaque or over-budget plan needs, which {@link scanSchema} makes
 * from its whole walk: each root property whose value a branch keyword
 * reaches a format under is left unchecked, keeping its `default` alone. The
 * unread subset readings differ only inside those values, and an applicator
 * only descends, so whatever they decide or change there (`useDefaults`,
 * `removeAdditional`) no other keyword sees: the root's others see keys
 * alone. The {@link IN_PLACE_KEYWORDS} would see the values, so a root
 * holding one makes the copy `true`, accepting every call, as do uncertain
 * roles and a format a branch keyword reaches outside every root property
 * (under the root's `additionalProperties`, say).
 */
const UNCHECKED: Removed = () => [];

/** One compile group; undefined annotates all formats, an array only its names. */
interface ReadingPlan {
  dialect: InputDialect;
  mode: Options;
  unknownFormats: readonly string[];
  annotations: readonly (readonly string[] | undefined)[];
  removed: readonly Removed[];
  reading?: SchemaReading;
}

/** The dialect `$schema` declares, if any; one no reading knows is an error. */
function declaredDialect({ $schema }: { $schema?: unknown }) {
  if (typeof $schema !== 'string') return undefined;
  const url = $schema.replace(/#$/, '').replace(/^http:/, 'https:');
  const dialect = INPUT_DIALECTS.get(url);
  if (dialect) return dialect;
  // The URL is the server's to choose, so it stays out of telemetry.
  throw new MetaError('JSON Schema declares an unsupported dialect');
}

/**
 * A copy of `schema` less what `removed` names in every schema object, or
 * the schema itself if nothing goes; with the formats an engine checks, those
 * among them a {@link BRANCH_KEYWORDS} keyword reaches, and whether
 * `nullable` appears. The schema objects are the root, the values below it
 * outside data and {@link DEFINITIONS} and, when the roles are certain
 * ({@link rolesCertain}), the targets of its pointers (the definitions among
 * them); otherwise any object can be a reference target, so every one reads
 * as a schema, with every format reached by a branch keyword anywhere. A
 * reading must never refuse a call its dialect accepts, so a copy that may
 * mean otherwise is `true`, accepting every call: one whose loss touches data
 * or a property map entry (an object it shares with a schema position, or,
 * under uncertain roles, any), a resource `$id`, or anything beside a
 * surviving `$dynamicRef`/`$recursiveRef`; and the {@link UNCHECKED} copy of
 * a schema whose root sees into its properties' values.
 */
function scanSchema(
  schema: AnySchemaObject,
  removed: readonly Removed[],
  dialect?: InputDialect
) {
  const copy = structuredClone(schema);
  const certain = rolesCertain(copy);
  const unchecked = removed.includes(UNCHECKED);
  // The clone keeps an object two places share: it is walked once per role,
  // and branch state, with root scope distinguishing only the cut copy.
  // Keywords are removed on its first walk as a schema.
  const visited = new Map<
    object,
    { states: Set<string>; roles: Set<McpSchemaRole>; lost: string[] }
  >();
  const formats = new Set<string>();
  const branched = new Set<string>();
  // The root properties in whose value a branch keyword reaches a format,
  // and the root itself (undefined) when it sees into those values.
  const reaching = new Set<string | undefined>();
  if (IN_PLACE_KEYWORDS.some((key) => key in copy)) reaching.add(undefined);
  let hasNullableKeyword = false;
  let hasBranchKeyword = false;
  let dialectSensitive = !certain;
  let tupleSensitive = !certain;
  let mutates = !certain;
  let isAdaptationUnsafe = false;
  let hasDynamicRef = false;
  let dynamicScopeCertain = true;
  let adapted: AnySchemaObject | boolean = schema;
  const keywordRole = (keyword: string): McpSchemaRole | undefined => {
    if (DATA_KEYWORDS.has(keyword)) return McpSchemaRole.Data;
    if (NAME_MAPS.has(keyword)) return McpSchemaRole.Map;
    return certain && DEFINITIONS.has(keyword)
      ? undefined
      : McpSchemaRole.Schema;
  };
  const childRole = (
    role: McpSchemaRole,
    keyword: string
  ): McpSchemaRole | undefined => {
    switch (role) {
      case McpSchemaRole.Data:
        return McpSchemaRole.Data;
      case McpSchemaRole.Map:
        return certain ? McpSchemaRole.Schema : keywordRole(keyword);
      case McpSchemaRole.Schema:
        return keywordRole(keyword);
      default:
        return assertNever(role);
    }
  };
  const visit = ({ node, role, underBranch, rootProperty }: SchemaVisit) => {
    if (Array.isArray(node)) {
      node.forEach((item) =>
        visit({ node: item, role, underBranch, rootProperty })
      );
    }
    if (!isRecord(node)) return;
    const seen = visited.get(node) ?? {
      states: new Set<string>(),
      roles: new Set<McpSchemaRole>(),
      lost: removed.flatMap((rule) => rule(node, node === copy)),
    };
    // Root scope affects only the cut copy, not planning or keyword removal.
    const state = JSON.stringify([
      role,
      underBranch,
      unchecked ? rootProperty : undefined,
    ]);
    if (seen.states.has(state)) return;
    seen.states.add(state);
    seen.roles.add(role);
    visited.set(node, seen);
    const asSchema = !certain || role === McpSchemaRole.Schema;
    if (asSchema) {
      if (typeof node.format === 'string') {
        formats.add(node.format);
        if (underBranch) branched.add(node.format);
        if (underBranch) reaching.add(rootProperty);
      }
      hasNullableKeyword ||= 'nullable' in node;
      const changesData =
        'default' in node || node.additionalProperties === false;
      mutates ||= changesData;
      tupleSensitive ||=
        Array.isArray(node.items) ||
        'prefixItems' in node ||
        'additionalItems' in node;
      dialectSensitive ||=
        (underBranch && changesData) ||
        Object.keys(node).some((key) => DIALECT_KEYWORDS.has(key)) ||
        (typeof node.$ref === 'string' && Object.keys(node).length > 1);
      hasBranchKeyword ||= Object.keys(node).some((key) =>
        BRANCH_KEYWORDS.has(key)
      );
      isAdaptationUnsafe ||= '$dynamicRef' in node || '$recursiveRef' in node;
      const dynamicRef =
        dialect === DRAFT_2020
          ? node.$dynamicRef
          : dialect === DRAFT_2019
            ? node.$recursiveRef
            : undefined;
      hasDynamicRef ||= dynamicRef !== undefined;
      dynamicScopeCertain &&=
        !(node !== copy && ('$id' in node || '$recursiveAnchor' in node)) &&
        !('$ref' in node && node.$ref !== '#') &&
        (dynamicRef === undefined ||
          dynamicRef === '#' ||
          (dialect === DRAFT_2020 &&
            typeof copy.$dynamicAnchor === 'string' &&
            dynamicRef === `#${copy.$dynamicAnchor}`));
    }
    const { lost } = seen;
    if (lost.length > 0 && (!certain || seen.roles.has(McpSchemaRole.Schema))) {
      adapted = copy;
      isAdaptationUnsafe ||=
        seen.roles.has(McpSchemaRole.Data) ||
        seen.roles.has(McpSchemaRole.Map) ||
        lost.includes('$id');
      for (const keyword of lost) delete node[keyword];
    }
    // The root's own `properties` open the scopes; a reference back to the
    // root from inside one keeps checking that property's value.
    const opens =
      role === McpSchemaRole.Map &&
      node === copy.properties &&
      rootProperty === undefined;
    for (const [keyword, value] of Object.entries(node)) {
      const next = childRole(role, keyword);
      if (!next) continue;
      visit({
        node: value,
        role: next,
        underBranch: underBranch || (asSchema && BRANCH_KEYWORDS.has(keyword)),
        rootProperty: opens ? keyword : rootProperty,
      });
    }
    if (certain && role === McpSchemaRole.Schema) {
      visit({
        node: pointerTarget(copy, node.$ref),
        role: McpSchemaRole.Schema,
        underBranch,
        rootProperty,
      });
    }
  };
  visit({ node: copy, role: McpSchemaRole.Schema, underBranch: false });
  if (removed.includes(UNCHECKED)) {
    adapted = certain && !reaching.has(undefined) ? copy : true;
    // Only now: a reference the walk had yet to follow still named the value.
    const properties = isRecord(copy.properties) ? copy.properties : {};
    for (const [name, value] of Object.entries(properties)) {
      if (!reaching.has(name)) continue;
      const given = isRecord(value) ? value.default : undefined;
      properties[name] = given === undefined ? true : { default: given };
    }
  }
  if (
    (isAdaptationUnsafe && adapted === copy) ||
    (hasDynamicRef && !dynamicScopeCertain)
  ) {
    adapted = true;
  }
  return {
    copy: adapted,
    formats: [...formats],
    branched: certain ? [...branched] : hasBranchKeyword ? [...formats] : [],
    hasNullableKeyword,
    dialectSensitive,
    tupleSensitive,
    mutates,
  };
}

/**
 * Group readings by dialect, adapted copy and policy. Format subsets vary at
 * validation time, not compile time. Opaque formats and over-budget subsets
 * need only UNCHECKED: it accepts everything the other readings accept.
 * The first reading still owns diagnostics; subsequent readings only decide
 * whether to accept, so their order within a compile group is immaterial.
 */
function planReadings(schema: AnySchemaObject): ReadingPlan[] {
  const declared = declaredDialect(schema);
  const {
    formats,
    branched,
    hasNullableKeyword,
    dialectSensitive,
    tupleSensitive,
    mutates,
  } = scanSchema(schema, []);
  const dialects = declared
    ? [declared]
    : [
        DRAFT_07,
        ...(dialectSensitive ? [DRAFT_2019] : []),
        ...(tupleSensitive ? [DRAFT_2020] : []),
      ];
  const unknownFormats = formats.filter((name) => !KNOWN_FORMATS.has(name));
  const explored = branched.filter((name) => KNOWN_FORMATS.has(name));
  const opaque = explored.length !== branched.length;
  const variants = dialects.flatMap((dialect) => {
    const own = dialect.options?.ignoreKeywordsWithRef ? [REF_SIBLINGS] : [];
    const removals = hasNullableKeyword ? [own, [...own, NULLABLE]] : [own];
    return removals.map((removed) => ({ dialect, removed }));
  });
  // Subset `mask` annotates the explored formats at its set bits; the full
  // mask is the annotating base reading, and the empty one the asserting base
  // reading when no format is left to annotate beside them.
  const plain = formats.filter(
    (name) => KNOWN_FORMATS.has(name) && !explored.includes(name)
  );
  const masks = Math.min(2 ** explored.length - 1, MAX_INPUT_READINGS);
  const subsets = Array.from({ length: masks }, (_, mask) => [
    ...plain,
    ...explored.filter((name, bit) => Math.floor(mask / 2 ** bit) % 2 === 1),
  ]).slice(plain.length > 0 ? 0 : 1);
  const unchecked =
    opaque ||
    (declared ? 1 : 3) *
      (hasNullableKeyword ? 2 : 1) *
      2 *
      (2 + subsets.length) >
      MAX_INPUT_READINGS;
  return variants.flatMap(({ dialect, removed }) => {
    const adapted = unchecked ? [...removed, UNCHECKED] : removed;
    // Without defaults or removable properties the policy cannot change data.
    return (
      mutates ? [TOOL_INPUT_SCHEMA_POLICY, {}] : [TOOL_INPUT_SCHEMA_POLICY]
    ).map((mode) => ({
      dialect,
      mode,
      unknownFormats,
      // Without branched formats, annotation subsumes assertion. Its errors
      // name only constraints this gate actually enforces.
      annotations:
        unchecked || branched.length === 0
          ? [undefined]
          : [[], undefined, ...subsets],
      removed: adapted,
    }));
  });
}

/**
 * The readings of a tool input schema that the Script argument gate checks a
 * program's call against ({@link planReadings}). A call any reading accepts
 * is valid: the gate must never block a call a server may accept. It is
 * best-effort: a schema no reading compiles goes to the server unchecked.
 * Each schema's compile groups own their engines and format state. Engines
 * are never shared between schema objects: Ajv resolves `$id` before content.
 */
export function createMcpInputSchemaReadings(): (
  schema: AnySchemaObject
) => Iterable<SchemaReading> {
  const plans = new WeakMap<object, ReadingPlan[]>();
  const copies = new WeakMap<
    object,
    Map<readonly Removed[], AnySchemaObject | boolean>
  >();
  const compileCopy = (
    engine: AjvCore,
    schema: AnySchemaObject,
    removed: readonly Removed[],
    dialect: InputDialect
  ) => {
    const bySchema =
      copies.get(schema) ??
      new Map<readonly Removed[], AnySchemaObject | boolean>();
    copies.set(schema, bySchema);
    const copy =
      bySchema.get(removed) ?? scanSchema(schema, removed, dialect).copy;
    bySchema.set(removed, copy);
    try {
      return engine.compile(copy);
    } catch (error) {
      if (copy === schema || !(error instanceof MissingRefError)) throw error;
      // The copy lost a reference target (or the schema lacks it): accept.
      bySchema.set(removed, true);
      return engine.compile(true);
    }
  };
  const createReading = (plan: ReadingPlan): SchemaReading => {
    const engine = new plan.dialect.Engine({
      strict: false,
      validateSchema: false,
      allErrors: true,
      validateFormats: plan.annotations.some((names) => names !== undefined),
      ...plan.dialect.options,
      ...plan.mode,
    });
    // One flag owner per compile group, never shared between schemas. The
    // gate rejects async validators before calling them. Validation and these
    // stock format checks are synchronous and invoke no caller callbacks:
    // setting this flag, validating, and saving errors cannot interleave.
    let annotated: ReadonlySet<string> | undefined;
    const annotates = (name: string) => !annotated || annotated.has(name);
    for (const [name, format] of Object.entries(fullFormats)) {
      if (format === true) {
        engine.addFormat(name, true);
      } else if (typeof format === 'object' && !(format instanceof RegExp)) {
        if (format.type === 'number') {
          engine.addFormat(name, {
            type: 'number',
            validate: (value: number) =>
              annotates(name) || format.validate(value) === true,
          });
        } else {
          // ajv's number definition permits an absent type, but fullFormats
          // explicitly tags every numeric format. The remainder is string-only.
          const check = (format as FormatDefinition<string>).validate;
          const pattern = typeof check === 'string' ? new RegExp(check) : check;
          engine.addFormat(
            name,
            (value: string) =>
              annotates(name) ||
              (pattern instanceof RegExp
                ? pattern.test(value)
                : pattern(value) === true)
          );
        }
      } else {
        const check = typeof format === 'string' ? new RegExp(format) : format;
        engine.addFormat(
          name,
          (value: string) =>
            annotates(name) ||
            (check instanceof RegExp ? check.test(value) : check(value))
        );
      }
    }
    // `id` throws; formatMinimum and kin are ajv-formats extensions, omitted.
    for (const keyword of ['id', ...(plan.dialect.without ?? [])]) {
      engine.removeKeyword(keyword);
    }
    // Only the server knows which values satisfy its custom formats.
    for (const name of plan.unknownFormats) engine.addFormat(name, true);
    const selections = plan.annotations.map((names) => names && new Set(names));
    // One SchemaReading per compile group lets the gate's existing outcome
    // cache own failed compiles too; format subsets never retry compilation.
    return {
      compile: (schema) => {
        const validate = compileCopy(
          engine,
          schema,
          plan.removed,
          plan.dialect
        );
        const wrapped = Object.assign(
          (data: unknown): data is unknown => {
            for (const [index, selection] of selections.entries()) {
              annotated = selection;
              const valid = validate(
                selections.length === 1 ? data : structuredClone(data)
              );
              if (index === 0) wrapped.errors = validate.errors;
              if (valid === true) {
                wrapped.errors = null;
                return true;
              }
            }
            return false;
          },
          {
            schema: validate.schema,
            schemaEnv: validate.schemaEnv,
            errors: validate.errors,
          }
        );
        return wrapped;
      },
      errorsText: (errors, options) => engine.errorsText(errors, options),
      opts: engine.opts,
    };
  };
  return function* read(schema) {
    const table = plans.get(schema) ?? planReadings(schema);
    plans.set(schema, table);
    for (const plan of table) yield (plan.reading ??= createReading(plan));
  };
}

/**
 * Creates the SDK client for one connection attempt. No client capabilities
 * are advertised and no elicitation, sampling, or roots handlers are
 * registered. The SDK still drives 2026-07-28 `input_required` results: a
 * `requestState`-only continuation is retried (echoing the state, on a new
 * request id) within the round cap, and an embedded input request fails
 * for lack of a handler (see `toMcpInputRequiredError`).
 */
export function createMcpClient({
  clientInfo,
  plan,
  probeTimeoutMs,
  connectSessionAttempts,
}: {
  clientInfo?: Implementation;
  plan: McpEraPlan;
  probeTimeoutMs: number;
  connectSessionAttempts?: number;
}): McpClient {
  const client = new McpClient(clientInfo ?? getMcpClientInfo(), {
    connectSessionAttempts,
    versionNegotiation:
      plan.negotiation === McpEraNegotiation.Legacy
        ? { mode: 'legacy' }
        : {
            mode:
              plan.negotiation === McpEraNegotiation.Pinned
                ? { pin: MCP_MODERN_PROTOCOL_VERSION }
                : 'auto',
            probe: { timeoutMs: probeTimeoutMs },
          },
    inputRequired: {
      autoFulfill: true,
      maxRounds: MCP_INPUT_REQUIRED_MAX_ROUNDS,
    },
    jsonSchemaValidator: createMcpOutputSchemaValidator(() =>
      client.getProtocolEra()
    ),
  });
  return client;
}

/**
 * The `server/discover` probe window when `remainingMs` of the connect
 * budget is left. A silent stdio probe means a legacy server (it runs on a
 * disposable child that must start first), so it gets at most half of what
 * is left, capped. It runs before the connect clock starts, so without a
 * caller deadline the `initialize` that follows still gets the whole connect
 * timeout; under a deadline it keeps the rest. An HTTP probe that times out
 * is a failed connection rather than an era verdict, so it gets the whole
 * budget to survive a cold start.
 */
export function mcpProtocolProbeTimeoutMs(
  transport: McpProbeTransport,
  remainingMs: number
): number {
  return transport === McpProbeTransport.Stdio
    ? Math.max(
        1,
        Math.min(
          MCP_STDIO_PROTOCOL_PROBE_TIMEOUT_MS,
          Math.floor(remainingMs / 2)
        )
      )
    : remainingMs;
}

/**
 * Forwards server `notifications/message` log entries to the CLI logger at
 * the matching level.
 */
export function registerMcpLoggingHandler(
  client: Client,
  logger: ILogger | undefined,
  serverName: string
): void {
  client.setNotificationHandler('notifications/message', (notification) => {
    const logData = {
      server: serverName,
      level: notification.params.level,
      logger: notification.params.logger,
      data: notification.params.data,
    };

    const uppercaseLevel = logData.level.toUpperCase();
    switch (logData.level) {
      case 'debug':
        logger?.debug(`[MCP ${uppercaseLevel}]`, logData);
        break;
      case 'info':
      case 'notice':
        logger?.info(`[MCP ${uppercaseLevel}]`, logData);
        break;
      case 'warning':
        logger?.warn(`[MCP ${uppercaseLevel}]`, logData);
        break;
      case 'error':
      case 'critical':
      case 'alert':
      case 'emergency':
        logger?.error(`[MCP ${uppercaseLevel}]`, logData);
        break;
      default:
        logger?.error(`[MCP UNKNOWN (${uppercaseLevel})]`, logData);
    }
  });
}
