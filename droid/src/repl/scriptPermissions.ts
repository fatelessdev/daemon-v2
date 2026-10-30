import { isDeepStrictEqual } from 'node:util';

import {
  parse,
  type CallExpression,
  type Expression,
  type PrivateIdentifier,
  type SpreadElement,
  type Super,
} from 'acorn';
import { simple } from 'acorn-walk';

import { scriptBareArgumentField } from '@/repl/nestedToolDeclarations';
import type { ReplToolBinding } from '@/repl/protocol/types';
import type {
  ScriptRunApproval,
  ScriptToolCallSite,
  ScriptToolInputTemplate,
} from '@/repl/types';

type ScriptAstNode = Expression | PrivateIdentifier | SpreadElement | Super;

type StaticValue = { ok: true; value: unknown } | { ok: false };

const DYNAMIC: StaticValue = { ok: false };

function literalValue(node: ScriptAstNode): StaticValue {
  switch (node.type) {
    case 'Literal':
      return node.value === null ||
        typeof node.value === 'string' ||
        typeof node.value === 'number' ||
        typeof node.value === 'boolean'
        ? { ok: true, value: node.value }
        : DYNAMIC;
    case 'TemplateLiteral': {
      const cooked = node.quasis[0]?.value.cooked;
      return node.expressions.length === 0 && typeof cooked === 'string'
        ? { ok: true, value: cooked }
        : DYNAMIC;
    }
    case 'UnaryExpression': {
      const argument = literalValue(node.argument);
      return node.operator === '-' &&
        argument.ok &&
        typeof argument.value === 'number'
        ? { ok: true, value: -argument.value }
        : DYNAMIC;
    }
    default:
      return DYNAMIC;
  }
}

function staticKey(key: ScriptAstNode, computed: boolean): string | undefined {
  if (!computed && key.type === 'Identifier') return key.name;
  const value = literalValue(key);
  return value.ok &&
    (typeof value.value === 'string' || typeof value.value === 'number')
    ? String(value.value)
    : undefined;
}

/**
 * What a value can be resolved against before the Script runs: `const`
 * names the source binds exactly once, every name it binds, and the
 * Script's `inputs`. `resolved` caches each constant so repeated references
 * cost one evaluation.
 */
type StaticScope = {
  constants: ReadonlyMap<string, Expression>;
  bindingCounts: ReadonlyMap<string, number>;
  inputs: Readonly<Record<string, string>> | undefined;
  resolved: Map<string, StaticValue>;
};

type Primitive = string | number | boolean | null;

/** Analysis runs before the Script's own limits, so it needs its own. */
const MAX_CONSTANT_DEPTH = 64;
const MAX_STATIC_STRING_LENGTH = 1_000_000;

function isPrimitive(value: unknown): value is Primitive {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function stringValue(text: string): StaticValue {
  return text.length > MAX_STATIC_STRING_LENGTH
    ? DYNAMIC
    : { ok: true, value: text };
}

function isUnbound(scope: StaticScope, name: string): boolean {
  return !scope.bindingCounts.has(name);
}

/**
 * The runtime transpiler rewrites DEL and non-ASCII characters in raw
 * template text to `\u` escapes, so String.raw would not see the source text.
 */
function hasEscapedRawText(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) >= 0x7f) return true;
  }
  return false;
}

function isStringRawTag(node: ScriptAstNode, scope: StaticScope): boolean {
  return (
    node.type === 'MemberExpression' &&
    !node.computed &&
    node.object.type === 'Identifier' &&
    node.object.name === 'String' &&
    node.property.type === 'Identifier' &&
    node.property.name === 'raw' &&
    isUnbound(scope, 'String')
  );
}

/**
 * Resolve a value expression known before the Script runs. Runtime approval
 * matching compares these values with the real input, so a value resolved
 * wrongly makes that call prompt again rather than run unapproved.
 */
function staticValue(
  node: ScriptAstNode,
  scope: StaticScope,
  resolving: ReadonlySet<string> = new Set()
): StaticValue {
  const template = (
    quasis: readonly (string | null | undefined)[],
    expressions: readonly ScriptAstNode[]
  ): StaticValue => {
    let text = quasis[0];
    if (typeof text !== 'string') return DYNAMIC;
    for (const [index, expression] of expressions.entries()) {
      const value = staticValue(expression, scope, resolving);
      const quasi = quasis[index + 1];
      if (!value.ok || !isPrimitive(value.value) || typeof quasi !== 'string') {
        return DYNAMIC;
      }
      text += String(value.value) + quasi;
      if (text.length > MAX_STATIC_STRING_LENGTH) return DYNAMIC;
    }
    return { ok: true, value: text };
  };
  switch (node.type) {
    case 'ArrayExpression': {
      const values: unknown[] = [];
      for (const element of node.elements) {
        if (!element || element.type === 'SpreadElement') return DYNAMIC;
        const value = staticValue(element, scope, resolving);
        if (!value.ok) return DYNAMIC;
        values.push(value.value);
      }
      return { ok: true, value: values };
    }
    case 'ObjectExpression': {
      const values: Record<string, unknown> = {};
      for (const property of node.properties) {
        if (
          property.type !== 'Property' ||
          property.kind !== 'init' ||
          property.method
        ) {
          return DYNAMIC;
        }
        const name = staticKey(property.key, property.computed);
        const value = staticValue(property.value, scope, resolving);
        if (name === undefined || !value.ok) return DYNAMIC;
        values[name] = value.value;
      }
      return { ok: true, value: values };
    }
    case 'TemplateLiteral':
      return template(
        node.quasis.map((quasi) => quasi.value.cooked),
        node.expressions
      );
    case 'TaggedTemplateExpression': {
      const raw = node.quasi.quasis.map((quasi) => quasi.value.raw);
      return isStringRawTag(node.tag, scope) && !raw.some(hasEscapedRawText)
        ? template(raw, node.quasi.expressions)
        : DYNAMIC;
    }
    case 'BinaryExpression': {
      if (node.operator !== '+') return DYNAMIC;
      const left = staticValue(node.left, scope, resolving);
      const right = staticValue(node.right, scope, resolving);
      if (!left.ok || !right.ok) return DYNAMIC;
      if (typeof left.value === 'string' || typeof right.value === 'string') {
        return isPrimitive(left.value) && isPrimitive(right.value)
          ? stringValue(String(left.value) + String(right.value))
          : DYNAMIC;
      }
      return typeof left.value === 'number' && typeof right.value === 'number'
        ? { ok: true, value: left.value + right.value }
        : DYNAMIC;
    }
    case 'Identifier': {
      const cached = scope.resolved.get(node.name);
      if (cached) return cached;
      const init = scope.constants.get(node.name);
      if (
        !init ||
        resolving.has(node.name) ||
        resolving.size >= MAX_CONSTANT_DEPTH
      ) {
        return DYNAMIC;
      }
      const value = staticValue(
        init,
        scope,
        new Set([...resolving, node.name])
      );
      // `const` fixes the binding, not an array's or object's contents, so
      // only a primitive is known to be unchanged when the call runs.
      const result = value.ok && isPrimitive(value.value) ? value : DYNAMIC;
      scope.resolved.set(node.name, result);
      return result;
    }
    case 'MemberExpression': {
      // The runtime freezes `inputs`, so a read of a supplied name is fixed.
      if (
        node.object.type !== 'Identifier' ||
        node.object.name !== 'inputs' ||
        !isUnbound(scope, 'inputs') ||
        !scope.inputs
      ) {
        return DYNAMIC;
      }
      const name = staticKey(node.property, node.computed);
      return name !== undefined && Object.hasOwn(scope.inputs, name)
        ? { ok: true, value: scope.inputs[name] }
        : DYNAMIC;
    }
    default:
      return literalValue(node);
  }
}

function inputTemplate(
  toolName: string,
  node: ScriptAstNode | undefined,
  scope: StaticScope
): ScriptToolInputTemplate {
  if (!node) return { opaque: false, values: {}, dynamicKeys: [] };
  // A bare argument is the value of the tool's one field, as the transpiler
  // wraps it before dispatch, so the runtime input matches this template.
  const bareField = scriptBareArgumentField(toolName);
  if (bareField !== undefined && node.type !== 'ObjectExpression') {
    const value = staticValue(node, scope);
    return value.ok
      ? { opaque: false, values: { [bareField]: value.value }, dynamicKeys: [] }
      : { opaque: false, values: {}, dynamicKeys: [bareField] };
  }
  if (node.type !== 'ObjectExpression') return { opaque: true };
  const values: Record<string, unknown> = {};
  const dynamicKeys = new Set<string>();
  for (const property of node.properties) {
    if (property.type !== 'Property') return { opaque: true };
    const name = staticKey(property.key, property.computed);
    if (name === undefined || property.kind !== 'init' || property.method) {
      return { opaque: true };
    }
    const resolved = staticValue(property.value, scope);
    if (resolved.ok) {
      values[name] = resolved.value;
      dynamicKeys.delete(name);
    } else {
      delete values[name];
      dynamicKeys.add(name);
    }
  }
  return { opaque: false, values, dynamicKeys: [...dynamicKeys] };
}

const TOOLS_GLOBAL = 'tools';

/** Names that reach tool bindings or run generated code the parser cannot see. */
const UNANALYZABLE_NAMES = new Set(['eval', 'Function', 'constructor']);

/** Return the `tools.<path>` segments and root node of a callee. */
function toolsCallee(
  callee: ScriptAstNode
): { path: string[]; root: ScriptAstNode } | undefined {
  const path: string[] = [];
  let current = callee;
  while (current.type === 'MemberExpression') {
    const segment = staticKey(current.property, current.computed);
    if (segment === undefined) return undefined;
    path.unshift(segment);
    current = current.object;
  }
  return current.type === 'Identifier' &&
    current.name === TOOLS_GLOBAL &&
    path.length > 0
    ? { path, root: current }
    : undefined;
}

function bindingKey(path: readonly string[]): string {
  return JSON.stringify(path);
}

/**
 * The bare argument of a `tools.<binding>(...)` call that the host wraps into
 * the tool's one field (`tools.ApplyPatch(patch)`), with the field it fills;
 * undefined for a tool without one, no argument, or an object or spread
 * argument, which pass as written. `bareFieldByPath` is the bindings' paths
 * that declare a bare field, keyed with `bindingKey`.
 */
export function bareArgument(
  node: CallExpression,
  bareFieldByPath: ReadonlyMap<string, string>
): { start: number; end: number; field: string } | undefined {
  const callee = toolsCallee(node.callee);
  const field = callee && bareFieldByPath.get(bindingKey(callee.path));
  const [argument] = node.arguments;
  return !field ||
    !argument ||
    argument.type === 'SpreadElement' ||
    argument.type === 'ObjectExpression'
    ? undefined
    : { start: argument.start, end: argument.end, field };
}

/** The paths of `bindings` whose tool takes a bare argument, keyed for `bareArgument`. */
export function bareFieldsByPath(
  bindings: readonly ReplToolBinding[]
): Map<string, string> {
  const byPath = new Map<string, string>();
  for (const binding of bindings) {
    const field = scriptBareArgumentField(binding.toolName);
    if (field !== undefined) byPath.set(bindingKey(binding.path), field);
  }
  return byPath;
}

/**
 * Find every direct `tools.<binding>(...)` call in Script source.
 *
 * Runtime approval matching cannot tell which call site made a nested call,
 * so the result is only sound when every call comes from a listed site.
 * Returns `undefined` when the source does not parse, or when it could reach
 * a binding another way: any other use of `tools` (alias, destructuring,
 * argument, reassignment, shadowing), a `tools` property access, code
 * generation (`eval`, `Function`, `constructor`), or dynamic `import()`.
 * The Script then gets no upfront approval and every nested call keeps its
 * per-call check.
 *
 * Input values resolve through primitive `const` names the source binds
 * exactly once, templates, `+`, `String.raw`, and reads of `inputs`; any
 * other value stays a runtime key.
 */
export function findScriptToolCalls(
  source: string,
  bindings: readonly ReplToolBinding[],
  inputs?: Readonly<Record<string, string>>
): ScriptToolCallSite[] | undefined {
  let program: ReturnType<typeof parse>;
  try {
    program = parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowAwaitOutsideFunction: true,
      allowHashBang: true,
      locations: true,
    });
  } catch {
    return undefined;
  }
  const toolNameByPath = new Map(
    bindings.map((binding) => [bindingKey(binding.path), binding.toolName])
  );
  const calls: {
    toolName: string;
    node: CallExpression;
  }[] = [];
  const callRoots = new Set<ScriptAstNode>();
  const toolsReferences: ScriptAstNode[] = [];
  const constants = new Map<string, Expression>();
  const bindingCounts = new Map<string, number>();
  let analyzable = true;
  const rejectName = (name: string | undefined) => {
    if (
      name !== undefined &&
      (name === TOOLS_GLOBAL || UNANALYZABLE_NAMES.has(name))
    ) {
      analyzable = false;
    }
  };
  simple(program, {
    CallExpression(node) {
      const callee = toolsCallee(node.callee);
      const toolName = callee && toolNameByPath.get(bindingKey(callee.path));
      if (!callee || !toolName) return;
      callRoots.add(callee.root);
      calls.push({ toolName, node });
    },
    VariableDeclaration(node) {
      if (node.kind !== 'const') return;
      for (const declarator of node.declarations) {
        if (declarator.id.type === 'Identifier' && declarator.init) {
          constants.set(declarator.id.name, declarator.init);
        }
      }
    },
    Identifier(node) {
      if (node.name === TOOLS_GLOBAL) toolsReferences.push(node);
      else rejectName(node.name);
    },
    Pattern(node) {
      if (node.type !== 'Identifier') return;
      rejectName(node.name);
      bindingCounts.set(node.name, (bindingCounts.get(node.name) ?? 0) + 1);
    },
    MemberExpression(node) {
      rejectName(staticKey(node.property, node.computed));
    },
    ObjectPattern(node) {
      for (const property of node.properties) {
        if (property.type === 'Property') {
          rejectName(staticKey(property.key, property.computed));
        }
      }
    },
    ImportExpression() {
      analyzable = false;
    },
  });
  if (!analyzable || toolsReferences.some((node) => !callRoots.has(node))) {
    return undefined;
  }
  // A name bound anywhere else (another declaration, a parameter, an
  // assignment) may not be this constant where it is read.
  for (const name of constants.keys()) {
    if (bindingCounts.get(name) !== 1) constants.delete(name);
  }
  const scope: StaticScope = {
    constants,
    bindingCounts,
    inputs,
    resolved: new Map(),
  };
  return calls.map(({ toolName, node }) => {
    const [argument] = node.arguments;
    return {
      toolName,
      line: node.loc?.start.line ?? 0,
      column: node.loc?.start.column ?? 0,
      input:
        argument?.type === 'SpreadElement'
          ? { opaque: true }
          : inputTemplate(toolName, argument, scope),
    };
  });
}

/**
 * Approved calls run without another check, so only a fully static template
 * covers a call, and only an input exactly equal to it.
 */
function inputMatchesTemplate(
  template: ScriptToolInputTemplate,
  input: Record<string, unknown>
): boolean {
  if (template.opaque || template.dynamicKeys.length > 0) return false;
  const { values } = template;
  const keys = Object.keys(input);
  return (
    keys.length === Object.keys(values).length &&
    keys.every(
      (key) =>
        Object.hasOwn(values, key) && isDeepStrictEqual(input[key], values[key])
    )
  );
}

/** Whether a runtime nested call matches a call site the user approved. */
export function isCoveredByScriptApproval(
  approval: ScriptRunApproval | undefined,
  toolName: string,
  input: Record<string, unknown>
): boolean {
  return (
    approval?.callSites.some(
      (site) =>
        site.toolName === toolName && inputMatchesTemplate(site.input, input)
    ) ?? false
  );
}
