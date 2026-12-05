import { full } from 'acorn-walk';

import {
  MAX_CONCURRENT_INNER_TOOL_CALLS,
  RENDERED_KEYS,
  RENDERED_SYMBOLS,
  UNKNOWN_BINDING_TEXT,
} from '@/repl/constants';
import { REPL_EVALUATE_LIMITS } from '@/repl/protocol/constants';
import { ScriptOracleStatus } from '@/repl/protocol/enums';
import type { DryRunNames, DryRunOptions, ParsedScript } from '@/repl/types';
import DRY_RUN_PRELUDE from '@/repl/worker/dryRunPrelude?raw' with { type: 'text' };
import { DryRunValuation } from '@/repl/worker/enums';

import type { AnyNode } from 'acorn';

// The prelude file is one function declaration, its module's default
// export; the export keyword goes so the function can be called as an
// expression where it is inlined.
const PRELUDE_FUNCTION = DRY_RUN_PRELUDE.trimEnd().replace(
  /^(?:\/\*[\s\S]*?\*\/\s*)?export default /,
  ''
);

/**
 * `base` with the shortest suffix that keeps it out of `program`. The
 * program is scanned once: every occurrence of `base` occupies the name
 * made of the digits that follow it, and every shorter one those digits
 * begin. Each occurrence occupies at most one name of each length, so the
 * first free index has fewer digits than the count of occurrences plus one
 * has, plus one; longer prefixes of a digit run are never a candidate and
 * are not collected.
 */
export function freshName(program: string, base: string): string {
  const runs = Array.from(
    program.matchAll(new RegExp(`${base.replaceAll('$', '\\$')}(\\d*)`, 'g')),
    ([, digits = '']) => digits
  );
  const longest = String(runs.length + 1).length + 1;
  const occupied = new Set<string>();
  for (const digits of runs) {
    for (let length = 0; length <= Math.min(digits.length, longest); length++)
      occupied.add(digits.slice(0, length));
  }
  if (!occupied.has('')) return base;
  for (let index = 0; ; index++) {
    if (!occupied.has(String(index))) return `${base}${index}`;
  }
}

/**
 * What the prelude must agree with the host on: the enum members the host
 * validates, how many calls the host dispatches at once, the worker's
 * text for a missing binding, the keys its rendering calls, and the
 * kernel's limits on the calls in flight.
 */
const FRAME_WIRE = JSON.stringify({
  status: ScriptOracleStatus,
  valuation: DryRunValuation,
  dispatchSlots: MAX_CONCURRENT_INNER_TOOL_CALLS,
  unknownBinding: UNKNOWN_BINDING_TEXT,
  rendered: { keys: RENDERED_KEYS, symbols: RENDERED_SYMBOLS },
  limits: {
    outstandingCalls: REPL_EVALUATE_LIMITS.outstandingCalls,
    inputBytes: REPL_EVALUATE_LIMITS.inputBytes,
  },
});

/**
 * The text an injected name must stay out of: the program, then the
 * decoded name of each identifier it writes with an escape (`__s\u0069te`),
 * which binds a name its source never spells.
 */
export function reservedNameText({ program, ast }: ParsedScript): string {
  if (!program.includes('\\u')) return program;
  const decoded: string[] = [];
  full(ast, (visited) => {
    const node = visited as AnyNode;
    if (
      node.type === 'Identifier' &&
      node.end - node.start !== node.name.length
    )
      decoded.push(node.name);
  });
  return [program, ...decoded].join('\n');
}

export function dryRunNames(parsed: ParsedScript): DryRunNames {
  const reserved = reservedNameText(parsed);
  return {
    api: freshName(reserved, '__dry'),
    site: freshName(reserved, '__site'),
  };
}

/**
 * The dry-run program: the real envelope's script prefix, the prelude, then
 * the instrumented body over the recorder instead of the run's bindings.
 * The body's site helper resolves to the sited recorder only for the run's
 * root (the api's, which the program cannot assign as it can `tools`), like
 * the real envelope's, and `inputs` is as immutable a binding as the
 * worker's own.
 */
export function dryRunEnvelope(
  body: string,
  options: DryRunOptions & {
    names: DryRunNames;
    /** The real envelope's start: its global declarations and binding capture. */
    prefix: string;
    /** Every bound path, so the recorder is shaped like the worker's binding tree. */
    toolPaths: ReadonlyArray<readonly string[]>;
    /** The static `tools.<path>` of each site whose call names no bound tool, by the site (`ScriptShape.unboundCalls`). */
    callees: ReadonlyArray<readonly [number, readonly string[]]>;
    /** Paths bound to Task, whose launch options are not part of the input. */
    taskPaths: readonly string[];
    /** Whether the program's text installs code a sink's rendering may run (`installsRenderableCode`). */
    renderable: boolean;
  }
): string {
  const { api, site } = options.names;
  const prelude = `(${PRELUDE_FUNCTION})(${[
    JSON.stringify(options.valuation),
    // Only a dry run's worker defines the op; the real valuation sends no frame.
    options.valuation === DryRunValuation.Taint
      ? '__script_oracle'
      : 'undefined',
    'exit',
    'tools',
    '__script_tools',
    'inputs',
    String(options.complete),
    JSON.stringify(options.toolPaths),
    JSON.stringify(options.callees),
    `new Set(${JSON.stringify(options.taskPaths)})`,
    FRAME_WIRE,
    String(options.renderable),
  ].join(', ')})`;
  return [
    `${options.prefix}const ${api} = ${prelude};`,
    `{let tools = ${api}.tools; const __script_tools = undefined; const inputs = ${api}.inputs;`,
    `const ${site} = (n, v, F) => v === ${api}.tools ? ${api}.siteView(n, F) : v;`,
    `${api}.ended((async () => {${body}\n})());}}\n`,
  ].join('\n');
}

/**
 * The taint path of `key` under `parent`, as the prelude writes it while it
 * encodes an input: `a.b[0].c`, with the whole input at `''`.
 */
export function inputPath(parent: string, key: string | number): string {
  if (typeof key === 'number') return `${parent}[${key}]`;
  return parent === '' ? key : `${parent}.${key}`;
}
