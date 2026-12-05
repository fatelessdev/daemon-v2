import {
  ancestor,
  base as baseVisitors,
  fullAncestor,
  simple,
} from 'acorn-walk';

import { RENDERED_KEYS, TOOLS_PARAMETER } from '@/repl/constants';
import type { DryRunNames, DryRunSource } from '@/repl/types';
import { SourceEditKind } from '@/repl/worker/enums';
import type { SourceEdits } from '@/repl/worker/sourceEdits';

import type {
  AnyNode,
  Identifier,
  MemberExpression,
  Node,
  Program,
  Property,
  ReturnStatement,
} from 'acorn';

type FunctionNode = Extract<
  AnyNode,
  {
    type:
      | 'FunctionDeclaration'
      | 'FunctionExpression'
      | 'ArrowFunctionExpression';
  }
>;
type LoopNode = Extract<
  AnyNode,
  {
    type:
      | 'WhileStatement'
      | 'DoWhileStatement'
      | 'ForStatement'
      | 'ForInStatement'
      | 'ForOfStatement';
  }
>;

const FUNCTION_TYPES: ReadonlySet<string> = new Set<FunctionNode['type']>([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

const LOOP_TYPES: ReadonlySet<string> = new Set<LoopNode['type']>([
  'WhileStatement',
  'DoWhileStatement',
  'ForStatement',
  'ForInStatement',
  'ForOfStatement',
]);

/** Whether assigning `node` to a name names it (NamedEvaluation): an anonymous function or class. */
function isAnonymousDefinition(node: AnyNode): boolean {
  return (
    node.type === 'ArrowFunctionExpression' ||
    ((node.type === 'FunctionExpression' || node.type === 'ClassExpression') &&
      !node.id)
  );
}

function isFunction(node: AnyNode): node is FunctionNode {
  return FUNCTION_TYPES.has(node.type);
}

/** How many function bodies enclose a node; acorn-walk's ancestor list ends with the node itself. */
export function functionDepth(ancestors: readonly Node[]): number {
  return ancestors
    .slice(0, -1)
    .filter((parent) => FUNCTION_TYPES.has(parent.type)).length;
}

/**
 * The depth of the frame a node runs in: a parameter list runs before its
 * function's frame exists, in the frame of the innermost function whose
 * body, not parameter list, holds it.
 */
function frameDepth(ancestors: readonly Node[]): number {
  let depth = functionDepth(ancestors);
  for (let index = ancestors.length - 2; index >= 0; index--) {
    const node = ancestors[index]! as AnyNode;
    if (!isFunction(node)) continue;
    const child = ancestors[index + 1]!;
    if (!node.params.some((param) => param === child)) break;
    depth--;
  }
  return depth;
}

/** The frame variable in scope `depth` function bodies deep: `<api>_F0` at the top level. */
function frameName(api: string, depth: number): string {
  return `${api}_F${depth}`;
}

function dryRunFrameName(ancestors: readonly Node[], api: string): string {
  return frameName(api, frameDepth(ancestors));
}

/**
 * Whether `node` is a number, or an operator over numbers alone, as Bun
 * prints `true` (`!0`), `undefined` (`void 0`) and `Infinity` (`1 / 0`). It
 * reads and converts nothing and cannot throw, so it needs no hook.
 */
function isNumberConstant(node: AnyNode): boolean {
  switch (node.type) {
    case 'Literal':
      return typeof node.value === 'number';
    case 'UnaryExpression':
      return isNumberConstant(node.argument);
    case 'BinaryExpression':
      return (
        node.operator !== 'in' &&
        node.operator !== 'instanceof' &&
        node.left.type !== 'PrivateIdentifier' &&
        isNumberConstant(node.left) &&
        isNumberConstant(node.right)
      );
    default:
      return false;
  }
}

/** Whether `name` where `at` is names what the run binds it to: a global no scope of the program shadows. */
type RunName = (name: string, at: Node) => boolean;

/**
 * Whether running `node` never completes normally: control leaves the
 * program through `throw`, the run's `exit()`, or a top-level `return`.
 * A `return` inside a function merges into its caller, so it does not count.
 */
function endsRun(
  node: AnyNode,
  insideFunction: boolean,
  runName: RunName
): boolean {
  switch (node.type) {
    case 'BlockStatement':
      return node.body.some((statement) =>
        endsRun(statement, insideFunction, runName)
      );
    case 'ThrowStatement':
      return true;
    case 'ReturnStatement':
      return !insideFunction;
    case 'ExpressionStatement': {
      const call =
        node.expression.type === 'AwaitExpression'
          ? node.expression.argument
          : node.expression;
      return (
        call.type === 'CallExpression' &&
        call.callee.type === 'Identifier' &&
        call.callee.name === 'exit' &&
        runName('exit', call)
      );
    }
    default:
      return false;
  }
}

/**
 * The name a reference is rooted at: an identifier, or `this` for a member
 * of `this` or `super` (a write through `super` lands on `this`).
 */
function rootIdentifier(node: AnyNode): string | undefined {
  let current = node;
  while (current.type === 'MemberExpression') current = current.object;
  if (current.type === 'Identifier') return current.name;
  if (current.type === 'ThisExpression' || current.type === 'Super')
    return 'this';
  return undefined;
}

function isToolsRooted(callee: AnyNode, runName: RunName): boolean {
  return (
    rootIdentifier(callee) === TOOLS_PARAMETER &&
    runName(TOOLS_PARAMETER, callee)
  );
}

/**
 * The name a write's object is reached from, through the calls on the way
 * (`m.get(k).x = v` writes into what `m` holds), or undefined for a write
 * into something no name reaches.
 */
function writeRoot(node: AnyNode): string | undefined {
  let current = node;
  for (;;) {
    if (current.type === 'MemberExpression') current = current.object;
    else if (current.type === 'CallExpression') current = current.callee;
    else if (current.type === 'ChainExpression') current = current.expression;
    else return rootIdentifier(current);
  }
}

/** The name a non-computed member reads; a private name keeps its `#`. */
function propertyName(member: MemberExpression): string | undefined {
  const { property } = member;
  return property.type === 'Identifier' || property.type === 'PrivateIdentifier'
    ? property.name
    : undefined;
}

/** The statement a try/finally may wrap: a labeled loop keeps its label on the loop. */
function wrappableStatement(node: Node, ancestors: readonly Node[]): Node {
  let statement = node;
  for (let index = ancestors.length - 2; index >= 0; index--) {
    const parent = ancestors[index]!;
    if (parent.type !== 'LabeledStatement') break;
    statement = parent;
  }
  return statement;
}

/** Visit a pattern and every pattern and target inside it, outermost first. */
export function visitPattern(
  pattern: AnyNode | null | undefined,
  visit: (node: AnyNode) => void
): void {
  if (!pattern) return;
  visit(pattern);
  switch (pattern.type) {
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        visitPattern(
          property.type === 'RestElement' ? property.argument : property.value,
          visit
        );
      }
      break;
    case 'ArrayPattern':
      for (const element of pattern.elements) visitPattern(element, visit);
      break;
    case 'AssignmentPattern':
      visitPattern(pattern.left, visit);
      break;
    case 'RestElement':
      visitPattern(pattern.argument, visit);
      break;
    default:
      break;
  }
}

/** Add every name a binding pattern declares to `names`. */
function patternNames(
  pattern: AnyNode | null | undefined,
  names: Set<string>
): void {
  visitPattern(pattern, (node) => {
    if (node.type === 'Identifier') names.add(node.name);
  });
}

/** The widest array pattern in a pattern: how many unknowns an unknown must yield for it. */
function patternWidth(pattern: AnyNode | null | undefined): number {
  let width = 0;
  visitPattern(pattern, (node) => {
    if (node.type !== 'ArrayPattern') return;
    const rest = node.elements.some(
      (element) => element?.type === 'RestElement'
    );
    width = Math.max(width, node.elements.length + (rest ? 1 : 0));
  });
  return width;
}

/**
 * Whether a pattern holds an object pattern that may bind from an unknown
 * what no real run binds. The engine reads the pattern's keys, and answers
 * `then` as the await machinery needs it, as none: a key that names `then`
 * or is computed may read it. A rest copies the unknown's listed keys,
 * which are marks, so it holds none of the result's fields.
 */
function misbinds(pattern: AnyNode | null | undefined): boolean {
  let binds = false;
  visitPattern(pattern, (node) => {
    if (node.type !== 'ObjectPattern') return;
    binds ||= node.properties.some(
      (property) =>
        property.type === 'RestElement' ||
        property.computed ||
        (property.key.type === 'Identifier'
          ? property.key.name
          : property.key.type === 'Literal'
            ? property.key.value
            : undefined) === 'then'
    );
  });
  return binds;
}

/**
 * How much folding work, in bindings, and how much merge text the
 * instrumentation spends on what skipped code writes before it leaves the
 * rest to the runtime: it runs on the host before approval, where no
 * deadline interrupts it.
 */
const MERGE_WORK = 1_000_000;
const MERGE_BYTES = 1_048_576;

type ClassNode = Extract<
  AnyNode,
  { type: 'ClassDeclaration' | 'ClassExpression' }
>;
/** What a call or `new` runs: a function, or a class whose constructor and fields run. */
type Callee = FunctionNode | ClassNode;

function isCallee(node: AnyNode): node is Callee {
  return (
    isFunction(node) ||
    node.type === 'ClassDeclaration' ||
    node.type === 'ClassExpression'
  );
}

/** A name one scope of the program declares, or a global no scope does. */
interface Binding {
  readonly id: number;
  readonly name: string;
  /** The node whose scope declares it; undefined for a global. */
  readonly scope: Node | undefined;
  constant: boolean;
  /** Whether a call hands it its value: a parameter, or a function's `arguments`. */
  parameter: boolean;
  /** The call a function literal is handed to, which hands that function's parameters their values. */
  handedTo?: AnyNode;
  /** Whether a value the dry run cannot see binds it: a caught exception. */
  unknown: boolean;
  /** The function or class a declaration binds it to; it holds that one only when nothing else binds it. */
  callee?: Callee;
  /** The expressions it is assigned: what it holds is reached through what they reference. */
  defs: AnyNode[];
  /** How many declarations and assignments bind it. */
  bindings: number;
  /** Where a `let`, `const`, or class binding leaves its temporal dead zone: the end of its declarator or declaration. */
  initializedAt?: number;
}

const THIS: Binding = {
  id: -1,
  name: 'this',
  scope: undefined,
  constant: true,
  parameter: false,
  unknown: false,
  defs: [],
  bindings: 0,
};

/** The callee a name holds through the whole run, when one declaration binds it and nothing reassigns it. */
function staticCallee(binding: Binding): Callee | undefined {
  return binding.bindings === 1 ? binding.callee : undefined;
}

function within(scope: Node, nodes: readonly Node[]): boolean {
  return nodes.some(
    (node) => scope.start >= node.start && scope.end <= node.end
  );
}

/** The scope a `var` binds in: the nearest function body, or the program. */
function varScope(ancestors: readonly Node[]): Node {
  for (let index = ancestors.length - 2; index >= 0; index--) {
    const node = ancestors[index]! as AnyNode;
    if (isFunction(node)) return node.body;
    if (node.type === 'Program') return node;
  }
  return ancestors[0]!;
}

/** The scope a lexical declaration binds in: its block, switch, or loop head. */
function lexicalScope(ancestors: readonly Node[]): Node {
  const parent = ancestors.at(-2)!;
  return parent.type === 'SwitchCase' ? ancestors.at(-3)! : parent;
}

/**
 * Every binding of the program, by the scope that declares it, read in one
 * pass: a name resolves to the binding visible where it is used. A
 * function's parameters belong to the function node, and the declarations
 * in its body (its `var`s included) to the body. A function declared in a
 * block binds only there: Bun prints a plain one as the block's `let`, and
 * an async or generator one is the block's own. The globals Bun declares
 * ahead of the program belong to the program; one only assignments bind
 * holds the callee its one assignment gives it, as a declaration's would.
 */
class Scopes {
  private readonly parents = new WeakMap<Node, Node>();

  private readonly tables = new WeakMap<Node, Map<string, Binding>>();

  private readonly globals = new Map<string, Binding>();

  private readonly argumentsOf = new WeakMap<Node, Binding>();

  /** Per body, its own function declarations' names and the other names a `var` or parameter binds there. */
  private readonly bodyNames = new WeakMap<
    Node,
    { functions: string[]; others: Set<string> }
  >();

  private nextId = 0;

  constructor(ast: Program, globals: readonly string[]) {
    const assigned: Array<
      [string, Node, AnyNode | undefined, Callee | undefined]
    > = [];
    fullAncestor(ast, (node, _state, ancestors) => {
      const parent = ancestors.at(-2) as AnyNode | undefined;
      if (parent) this.parents.set(node, parent);
      const n = node as AnyNode;
      switch (n.type) {
        case 'VariableDeclaration': {
          const scope =
            n.kind === 'var' ? varScope(ancestors) : lexicalScope(ancestors);
          const iterated =
            parent?.type === 'ForOfStatement' && parent.left === n
              ? parent.right
              : undefined;
          for (const declarator of n.declarations) {
            const names = new Set<string>();
            patternNames(declarator.id, names);
            const { init } = declarator;
            const callee =
              declarator.id.type === 'Identifier' && init && isCallee(init)
                ? init
                : undefined;
            for (const name of names) {
              if (n.kind === 'var') this.namesOf(scope).others.add(name);
              this.declare(scope, name, {
                constant: n.kind === 'const',
                def: init ?? iterated,
                callee,
                initializedAt: n.kind === 'var' ? undefined : declarator.end,
              });
            }
          }
          break;
        }
        case 'FunctionDeclaration':
        case 'ClassDeclaration': {
          if (!n.id) break;
          const scope = lexicalScope(ancestors);
          this.declare(scope, n.id.name, {
            callee: n,
            initializedAt: n.type === 'ClassDeclaration' ? n.end : undefined,
          });
          if (n.type === 'FunctionDeclaration' && varScope(ancestors) === scope)
            this.namesOf(scope).functions.push(n.id.name);
          break;
        }
        case 'CatchClause': {
          const names = new Set<string>();
          patternNames(n.param, names);
          for (const name of names) this.declare(n, name, { unknown: true });
          break;
        }
        case 'AssignmentExpression': {
          const names = new Set<string>();
          patternNames(n.left, names);
          const callee =
            n.operator === '=' &&
            n.left.type === 'Identifier' &&
            isCallee(n.right)
              ? n.right
              : undefined;
          for (const name of names) assigned.push([name, n, n.right, callee]);
          break;
        }
        case 'UpdateExpression':
          if (n.argument.type === 'Identifier')
            assigned.push([n.argument.name, n, undefined, undefined]);
          break;
        case 'ForInStatement':
        case 'ForOfStatement': {
          if (n.left.type === 'VariableDeclaration') break;
          const names = new Set<string>();
          patternNames(n.left, names);
          for (const name of names)
            assigned.push([
              name,
              n,
              n.type === 'ForOfStatement' ? n.right : undefined,
              undefined,
            ]);
          break;
        }
        default:
          break;
      }
      if (isFunction(n)) {
        const handedTo =
          (parent?.type === 'CallExpression' ||
            parent?.type === 'NewExpression') &&
          parent.arguments.some((argument) => argument === n)
            ? parent
            : undefined;
        const names = new Set<string>();
        for (const param of n.params) patternNames(param, names);
        for (const name of names) {
          this.namesOf(n.body).others.add(name);
          this.declare(n, name, { parameter: true, handedTo });
        }
        if (
          n.type === 'FunctionExpression' &&
          n.id &&
          !this.table(n).has(n.id.name)
        )
          this.declare(n, n.id.name, { callee: n });
      }
    });
    const topLevel = this.table(ast);
    for (const name of globals)
      if (!topLevel.has(name)) topLevel.set(name, this.create(name, ast));
    for (const [name, from, def, callee] of assigned) {
      const binding = this.resolve(name, from);
      binding.bindings++;
      if (def) binding.defs.push(def);
      if (callee) binding.callee ??= callee;
    }
  }

  private namesOf(body: Node) {
    let names = this.bodyNames.get(body);
    if (!names) {
      names = { functions: [], others: new Set() };
      this.bodyNames.set(body, names);
    }
    return names;
  }

  /**
   * Whether a body's own function declarations bind alike once the body
   * sits in a block: no other declaration there shares a name with one, so
   * sloppy hoisting out of nested blocks, the `arguments` a parameter
   * maps, and the early errors of a block all stay as they were.
   */
  blockSafe(body: Node): boolean {
    const names = this.bodyNames.get(body);
    if (!names) return true;
    const seen = new Set<string>();
    for (const name of names.functions) {
      if (seen.has(name) || names.others.has(name)) return false;
      seen.add(name);
    }
    return true;
  }

  private table(scope: Node): Map<string, Binding> {
    let table = this.tables.get(scope);
    if (!table) {
      table = new Map();
      this.tables.set(scope, table);
    }
    return table;
  }

  private create(name: string, scope: Node | undefined): Binding {
    return {
      id: this.nextId++,
      name,
      scope,
      constant: false,
      parameter: false,
      unknown: false,
      defs: [],
      bindings: 0,
    };
  }

  private declare(
    scope: Node,
    name: string,
    how: {
      constant?: boolean;
      def?: AnyNode;
      callee?: Callee;
      parameter?: boolean;
      handedTo?: AnyNode;
      unknown?: boolean;
      initializedAt?: number;
    }
  ): void {
    const table = this.table(scope);
    let binding = table.get(name);
    if (!binding) {
      binding = this.create(name, scope);
      table.set(name, binding);
    }
    binding.bindings++;
    if (how.constant) binding.constant = true;
    if (how.def) binding.defs.push(how.def);
    if (how.callee) binding.callee ??= how.callee;
    if (how.parameter) binding.parameter = true;
    if (how.handedTo) binding.handedTo = how.handedTo;
    if (how.unknown) binding.unknown = true;
    if (how.initializedAt !== undefined)
      binding.initializedAt ??= how.initializedAt;
  }

  parent(node: Node): Node | undefined {
    return this.parents.get(node);
  }

  /** Whether `node` declares a name for the code inside it. */
  declares(node: Node): boolean {
    return (this.tables.get(node)?.size ?? 0) > 0;
  }

  global(name: string): Binding {
    let binding = this.globals.get(name);
    if (!binding) {
      binding = this.create(name, undefined);
      this.globals.set(name, binding);
    }
    return binding;
  }

  /** The binding `name` refers to at `from`. */
  resolve(name: string, from: Node): Binding {
    if (name === 'this') return THIS;
    for (
      let node: Node | undefined = from;
      node;
      node = this.parents.get(node)
    ) {
      const binding = this.tables.get(node)?.get(name);
      if (binding) return binding;
      const n = node as AnyNode;
      if (
        name === 'arguments' &&
        isFunction(n) &&
        n.type !== 'ArrowFunctionExpression'
      ) {
        let implicit = this.argumentsOf.get(n);
        if (!implicit) {
          implicit = this.create(name, n);
          implicit.parameter = true;
          implicit.bindings = 1;
          this.argumentsOf.set(n, implicit);
        }
        return implicit;
      }
    }
    return this.global(name);
  }

  /** Every binding visible at `from`, the nearest of each name. */
  visible(from: Node): Binding[] {
    const seen = new Map<string, Binding>();
    for (
      let node: Node | undefined = from;
      node;
      node = this.parents.get(node)
    ) {
      for (const [name, binding] of this.tables.get(node) ?? []) {
        if (!seen.has(name)) seen.set(name, binding);
      }
    }
    return [...seen.values()];
  }
}

interface Mutation {
  owner?: Binding;
  method?: string;
  targets: Binding[];
}

/**
 * What code can write: bindings it assigns (`names`) and those whose
 * contents it may change (`roots`: the object of a member write, update,
 * or delete, and the receiver of a call through a computed name). A
 * receiver called through a static name goes in `reads`, with the names
 * called: the merge asks the guest, which holds the receiver, whether each
 * is a built-in that leaves it as it was.
 */
interface Writes {
  names: Set<Binding>;
  roots: Set<Binding>;
  reads: Map<Binding, Set<string>>;
  /**
   * Roots of the arguments handed to a method call, with the method's
   * owner when it is a name: the merge asks the guest whether the method is
   * a built-in that leaves its arguments alone, and marks them otherwise.
   */
  mutations: Map<string, Mutation>;
  /** Callees it runs, with the roots of the arguments each call hands them. */
  calls: Map<Callee, Set<Binding>>;
  /** Methods it calls by static name (`*` for a computed one), with the roots of the arguments handed. */
  methods: Map<string, Set<Binding>>;
  /** Property names it reads or writes (`*` for a computed one), whose program-defined accessors run. */
  accessed: Set<string>;
  /** Whether it runs code the dry run cannot resolve, which may write anything in scope. */
  opaque: boolean;
  /** Whether it writes into what a call hands it, through a parameter or `arguments`. */
  throughParameters: boolean;
  /** Whether folding it outran the instrumentation budget, so what it writes is not known. */
  exceeded: boolean;
}

function emptyWrites(): Writes {
  return {
    names: new Set(),
    roots: new Set(),
    reads: new Map(),
    mutations: new Map(),
    calls: new Map(),
    methods: new Map(),
    accessed: new Set(),
    opaque: false,
    throughParameters: false,
    exceeded: false,
  };
}

/** Writes that are shared, as a node's scan or a callee's summary: read, never written into. */
type ReadonlyWrites = {
  readonly [K in keyof Writes]: Writes[K] extends Map<infer Key, infer Value>
    ? ReadonlyMap<Key, Value extends Set<infer V> ? ReadonlySet<V> : Value>
    : Writes[K] extends Set<infer V>
      ? ReadonlySet<V>
      : Writes[K];
};

function addTo<K, V>(map: Map<K, Set<V>>, key: K, values: Iterable<V>) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  for (const value of values) set.add(value);
}

function addMutation(writes: Writes, mutation: Mutation): void {
  const key = `${mutation.owner?.id ?? ''}:${mutation.method ?? ''}:${mutation.targets.map((target) => target.id).join(',')}`;
  if (!writes.mutations.has(key)) writes.mutations.set(key, mutation);
}

/** Whether a chain starts at a value the program made there (a literal, an awaited result), which no name reaches. */
function freshBase(start: AnyNode): boolean {
  let base = start;
  for (;;) {
    if (base.type === 'MemberExpression') base = base.object;
    else if (base.type === 'CallExpression') base = base.callee;
    else if (base.type === 'ChainExpression') base = base.expression;
    else break;
  }
  return (
    base.type === 'ArrayExpression' ||
    base.type === 'ObjectExpression' ||
    base.type === 'Literal' ||
    base.type === 'TemplateLiteral' ||
    base.type === 'AwaitExpression' ||
    base.type === 'NewExpression'
  );
}

/** What `node` itself writes, apart from the code inside it, every reference resolved where it appears. */
function ownWrites(node: AnyNode, writes: Writes, scopes: Scopes): void {
  const target = (pattern: AnyNode | null | undefined, at: Node): void =>
    visitPattern(pattern, (written) => {
      if (written.type === 'Identifier') {
        writes.names.add(scopes.resolve(written.name, at));
        return;
      }
      if (written.type !== 'MemberExpression') return;
      writes.accessed.add(
        written.computed ? '*' : (propertyName(written) ?? '*')
      );
      const root = writeRoot(written);
      if (root === undefined) return;
      writes.roots.add(scopes.resolve(root, at));
      // A property of the global object is a global the program may read bare.
      if (
        root === 'globalThis' &&
        written.object.type === 'Identifier' &&
        !written.computed
      ) {
        const name = propertyName(written);
        if (name !== undefined) writes.names.add(scopes.global(name));
      }
    });
  const invoke = (
    call: Extract<AnyNode, { type: 'CallExpression' | 'NewExpression' }>
  ) => {
    const { callee } = call;
    // What the call may change through its arguments: whatever a name
    // reaches among them.
    const targets = new Set<Binding>();
    for (const argument of call.arguments) {
      const root = writeRoot(
        argument.type === 'SpreadElement' ? argument.argument : argument
      );
      if (root !== undefined) targets.add(scopes.resolve(root, call));
    }
    const unresolved = () => {
      writes.opaque = true;
      for (const root of targets) writes.roots.add(root);
    };
    if (callee.type === 'Identifier') {
      const binding = scopes.resolve(callee.name, call);
      const resolved = staticCallee(binding);
      if (resolved) addTo(writes.calls, resolved, targets);
      // A global the program never binds is a built-in's.
      else if (binding.scope !== undefined) unresolved();
      return;
    }
    if (isCallee(callee)) {
      addTo(writes.calls, callee, targets);
      return;
    }
    // The class around a `super(...)` folds in its superclass.
    if (callee.type === 'Super') return;
    if (callee.type !== 'MemberExpression') {
      unresolved();
      return;
    }
    const root = writeRoot(callee);
    const binding = root === undefined ? undefined : scopes.resolve(root, call);
    if (call.type === 'NewExpression') {
      // A constructor reached through a global (`new Intl.Collator()`) is a built-in's.
      if (!binding || binding === THIS || binding.scope !== undefined)
        unresolved();
      return;
    }
    const name = callee.computed ? undefined : propertyName(callee);
    if (binding) {
      if (name !== undefined) addTo(writes.reads, binding, [name]);
      else writes.roots.add(binding);
    } else if (freshBase(callee)) {
      for (const handed of targets) writes.roots.add(handed);
    } else {
      // A receiver no name reaches (`(a || b).push(x)`) may be any object.
      unresolved();
    }
    addTo(writes.methods, name ?? '*', targets);
    if (targets.size > 0) {
      const owner =
        callee.object.type === 'Identifier'
          ? scopes.resolve(callee.object.name, call)
          : undefined;
      addMutation(writes, { owner, method: name, targets: [...targets] });
    }
  };
  switch (node.type) {
    case 'AssignmentExpression':
      target(node.left, node);
      break;
    case 'UpdateExpression':
      target(node.argument, node);
      break;
    case 'UnaryExpression':
      if (node.operator === 'delete') target(node.argument, node);
      break;
    case 'MemberExpression':
      writes.accessed.add(node.computed ? '*' : (propertyName(node) ?? '*'));
      break;
    case 'CallExpression':
    case 'NewExpression':
      invoke(node);
      break;
    case 'VariableDeclaration':
      if (node.kind !== 'var') break;
      for (const declarator of node.declarations) {
        if (declarator.init) target(declarator.id, node);
      }
      break;
    case 'ForInStatement':
    case 'ForOfStatement':
      if (node.left.type !== 'VariableDeclaration') target(node.left, node);
      else if (node.left.kind === 'var')
        target(node.left.declarations[0]?.id, node);
      break;
    default:
      break;
  }
}

/** Writes of code that writes nothing. */
const NO_WRITES: ReadonlyWrites = emptyWrites();

function writesNothing(writes: ReadonlyWrites): boolean {
  return (
    writes.names.size === 0 &&
    writes.roots.size === 0 &&
    writes.reads.size === 0 &&
    writes.mutations.size === 0 &&
    writes.calls.size === 0 &&
    writes.methods.size === 0 &&
    writes.accessed.size === 0 &&
    !writes.opaque &&
    !writes.throughParameters &&
    !writes.exceeded
  );
}

/** What `parts` write, in order: a lone part as it is, several joined into new writes. */
function joinWrites(parts: readonly ReadonlyWrites[]): ReadonlyWrites {
  if (parts.length === 0) return NO_WRITES;
  if (parts.length === 1) return parts[0]!;
  const joined = emptyWrites();
  for (const part of parts) {
    for (const name of part.names) joined.names.add(name);
    for (const root of part.roots) joined.roots.add(root);
    for (const [binding, called] of part.reads)
      addTo(joined.reads, binding, called);
    for (const [key, mutation] of part.mutations)
      if (!joined.mutations.has(key)) joined.mutations.set(key, mutation);
    for (const [callee, targets] of part.calls)
      addTo(joined.calls, callee, targets);
    for (const [method, targets] of part.methods)
      addTo(joined.methods, method, targets);
    for (const name of part.accessed) joined.accessed.add(name);
    if (part.opaque) joined.opaque = true;
    if (part.throughParameters) joined.throughParameters = true;
    if (part.exceeded) joined.exceeded = true;
  }
  return joined;
}

type WalkStep = (
  node: Node,
  state: unknown,
  visit: (child: Node, childState: unknown, category?: string) => void
) => void;

/**
 * What code writes: a node's writes are its children's, in walk order, then
 * its own. Each node is read once and its writes kept, so a merge site
 * reuses what the sites inside it found instead of walking their code again.
 */
function writeScanner(scopes: Scopes): (node: AnyNode) => ReadonlyWrites {
  const known = new WeakMap<Node, ReadonlyWrites>();
  // The walker visits some children under a category (`Expression`,
  // `Pattern`) that walks the same node again under its own type, where its
  // own writes are found.
  const writesOf = (node: Node, category?: string): ReadonlyWrites => {
    if (category === undefined) {
      const found = known.get(node);
      if (found) return found;
    }
    const parts: ReadonlyWrites[] = [];
    const step = baseVisitors[
      (category ?? node.type) as keyof typeof baseVisitors
    ] as WalkStep;
    step(node, undefined, (child, _state, childCategory) => {
      const part = writesOf(child, childCategory);
      if (part !== NO_WRITES) parts.push(part);
    });
    if (category !== undefined) return joinWrites(parts);
    const own = emptyWrites();
    ownWrites(node as AnyNode, own, scopes);
    if (!writesNothing(own)) parts.push(own);
    const writes = joinWrites(parts);
    known.set(node, writes);
    return writes;
  };
  return (node) => writesOf(node);
}

function hasLoopExit(node: AnyNode): boolean {
  let found = false;
  simple(node, {
    BreakStatement() {
      found = true;
    },
    ContinueStatement() {
      found = true;
    },
  });
  return found;
}

/** Whether `node` declares a binding disposed of as its scope exits, by a throw too. */
function disposes(node: AnyNode | null | undefined): boolean {
  return (
    node?.type === 'VariableDeclaration' &&
    (node.kind === 'using' || node.kind === 'await using')
  );
}

/**
 * Whether a rejection reaching the last of `ancestors` can only fail the
 * run: no function holds it, whose promise a caller may catch, and no
 * handler, finalizer, disposal, or iterator it leaves open (a loop's, a
 * pattern's) runs program code first.
 */
function rejectionEndsRun(ancestors: readonly Node[]): boolean {
  for (let index = ancestors.length - 2; index >= 0; index--) {
    const node = ancestors[index]! as AnyNode;
    const child = ancestors[index + 1];
    if (isFunction(node)) return false;
    if (
      node.type === 'TryStatement' &&
      child !== node.finalizer &&
      (node.finalizer || (child === node.block && node.handler))
    )
      return false;
    if (
      ((node.type === 'BlockStatement' ||
        node.type === 'StaticBlock' ||
        node.type === 'Program') &&
        node.body.some(disposes)) ||
      (node.type === 'SwitchStatement' &&
        node.cases.some((clause) => clause.consequent.some(disposes))) ||
      (node.type === 'ForStatement' && disposes(node.init)) ||
      (node.type === 'ForOfStatement' && child !== node.right) ||
      node.type === 'ArrayPattern'
    )
      return false;
  }
  return true;
}

/** The site of the `tools` read a call's callee is rooted at, which the call is recorded at. */
function toolCallSite(
  node: AnyNode,
  sites: DryRunSource['sites']
): number | undefined {
  if (node.type !== 'CallExpression') return undefined;
  let root = node.callee;
  while (root.type === 'MemberExpression') root = root.object;
  return root !== node.callee && root.type === 'Identifier'
    ? sites.get(root.start)
    : undefined;
}

/**
 * The statement a break or continue leaves (the labeled one, or the nearest
 * loop, or switch for a break) with the ancestors down to it.
 */
function exitTarget(
  ancestors: readonly Node[],
  label: string | undefined,
  isBreak: boolean
): { node: AnyNode; ancestors: readonly Node[] } | undefined {
  for (let index = ancestors.length - 2; index >= 0; index--) {
    const node = ancestors[index]! as AnyNode;
    if (label !== undefined) {
      if (node.type === 'LabeledStatement' && node.label.name === label)
        return {
          node: node.body,
          ancestors: [...ancestors.slice(0, index + 1), node.body],
        };
      continue;
    }
    if (
      LOOP_TYPES.has(node.type) ||
      (isBreak && node.type === 'SwitchStatement')
    )
      return { node, ancestors: ancestors.slice(0, index + 1) };
    if (isFunction(node)) return undefined;
  }
  return undefined;
}

/** The name a property or method is defined under; undefined for a computed key, which may be any name. */
function keyName(node: {
  key: AnyNode;
  computed: boolean;
}): string | undefined {
  if (node.computed) return undefined;
  const { key } = node;
  if (key.type === 'Identifier' || key.type === 'PrivateIdentifier')
    return key.name;
  return key.type === 'Literal' && typeof key.value === 'string'
    ? key.value
    : undefined;
}

/**
 * Whether the program's text installs code a sink's rendering may run,
 * where no write the dry run sees could: an accessor in a literal or class,
 * a literal or class member under a key rendering calls or a computed one,
 * or a member a pattern, a `for…of` head, or `super` writes under such a
 * key (a `for…in` head writes only strings).
 */
export function installsRenderableCode(ast: Program): boolean {
  let installs = false;
  const rendered = (name: string | undefined) =>
    name !== undefined && RENDERED_KEYS.includes(name);
  const member = (node: { kind?: string; computed: boolean; key: AnyNode }) => {
    if (
      node.kind === 'get' ||
      node.kind === 'set' ||
      node.computed ||
      rendered(keyName(node))
    )
      installs = true;
  };
  const unseenTarget = (node: AnyNode) => {
    if (
      node.type === 'MemberExpression' &&
      (node.computed || rendered(propertyName(node)))
    )
      installs = true;
  };
  ancestor(ast, {
    Property(node, _state, ancestors) {
      if (ancestors.at(-2)?.type === 'ObjectExpression') member(node);
    },
    MethodDefinition: member,
    PropertyDefinition: member,
    AssignmentExpression({ left }) {
      if (left.type !== 'MemberExpression') visitPattern(left, unseenTarget);
      else if (left.object.type === 'Super') unseenTarget(left);
    },
    ForOfStatement({ left }) {
      visitPattern(left, unseenTarget);
    },
  });
  return installs;
}

/**
 * Every callee the program may hold under a property name, so a call or
 * an access through that name in skipped code reaches what it writes:
 * methods and function-valued properties of object literals and classes
 * (accessors apart, which an access runs), callees assigned to a member,
 * and under every name (`'*'`) those whose name the text does not spell
 * (a computed key or member, an array element, a callee handed to
 * `Object` or `Reflect`, which can define it under any name).
 */
function calleeIndex(ast: Program, scopes: Scopes) {
  const methods = new Map<string, Callee[]>();
  const accessors = new Map<string, Callee[]>();
  const add = (
    map: Map<string, Callee[]>,
    name: string | undefined,
    value: AnyNode | null | undefined,
    at: Node
  ) => {
    if (!value) return;
    const callee = isCallee(value)
      ? value
      : value.type === 'Identifier'
        ? staticCallee(scopes.resolve(value.name, at))
        : undefined;
    if (!callee) return;
    const key = name ?? '*';
    const list = map.get(key);
    if (list) list.push(callee);
    else map.set(key, [callee]);
  };
  simple(ast, {
    Property(node) {
      const accessor = node.kind === 'get' || node.kind === 'set';
      add(accessor ? accessors : methods, keyName(node), node.value, node);
    },
    MethodDefinition(node) {
      const accessor = node.kind === 'get' || node.kind === 'set';
      add(accessor ? accessors : methods, keyName(node), node.value, node);
    },
    PropertyDefinition(node) {
      add(methods, keyName(node), node.value, node);
    },
    AssignmentExpression(node) {
      const { left } = node;
      if (left.type === 'MemberExpression')
        add(
          methods,
          left.computed ? undefined : propertyName(left),
          node.right,
          node
        );
    },
    ArrayExpression(node) {
      for (const element of node.elements) {
        if (element && element.type !== 'SpreadElement')
          add(methods, undefined, element, node);
      }
    },
    CallExpression(node) {
      const root = rootIdentifier(node.callee);
      if (root !== 'Object' && root !== 'Reflect') return;
      // A callee handed in, or inside a literal handed in (a descriptor's
      // `value` or accessor, an assigned source's method), may land under
      // any name; one inside another call's arguments is that call's.
      const handed = (value: AnyNode | null | undefined): void => {
        if (!value) return;
        if (isCallee(value) || value.type === 'Identifier')
          add(methods, undefined, value, node);
        else if (value.type === 'ObjectExpression')
          for (const property of value.properties) {
            if (property.type === 'SpreadElement') {
              handed(property.argument);
              continue;
            }
            const key = keyName(property);
            if (key === 'get' || key === 'set')
              add(accessors, undefined, property.value, node);
            handed(property.value);
          }
        else if (value.type === 'ArrayExpression')
          for (const element of value.elements) handed(element);
        else if (value.type === 'SpreadElement') handed(value.argument);
      };
      for (const argument of node.arguments) handed(argument);
    },
  });
  const named = (map: Map<string, Callee[]>) => {
    let all: Callee[] | undefined;
    return (name: string): readonly Callee[] => {
      if (name === '*') {
        all ??= [...map.values()].flat();
        return all;
      }
      const any = map.get('*') ?? [];
      const own = map.get(name);
      return own ? [...own, ...any] : any;
    };
  };
  return {
    methodsNamed: named(methods),
    accessorsNamed: named(accessors),
    /** Whether a program callee may answer a call through `name`. */
    hasMethod: (name: string) => methods.has(name) || methods.has('*'),
  };
}

/** Where an arrow's `=>` ends, past the comments between its parameters and its body. */
function arrowBodyStart(program: string, from: number): number {
  let at = from;
  for (;;) {
    const rest = program.slice(at);
    const skip =
      /^(?:\s+|[()]|async\b|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?\*\/)/.exec(
        rest
      );
    if (skip) {
      at += skip[0].length;
      continue;
    }
    if (rest.startsWith('=>')) return at + 2;
    return at;
  }
}

/**
 * Whether evaluating `node` can short-circuit the optional chain it sits in:
 * it is an optional link, or follows one. A parenthesized chain ends there.
 */
function shortCircuits(node: AnyNode): boolean {
  if (node.type === 'MemberExpression')
    return node.optional || shortCircuits(node.object);
  if (node.type === 'CallExpression')
    return node.optional || shortCircuits(node.callee);
  return false;
}

const strictBodies = new WeakMap<Node, boolean>();

/** Whether a body's directive prologue says `'use strict'`; read once per body. */
function hasUseStrict(body: Program | AnyNode): boolean {
  const cached = strictBodies.get(body);
  if (cached !== undefined) return cached;
  let strict = false;
  if (body.type === 'Program' || body.type === 'BlockStatement') {
    for (const statement of body.body) {
      if (
        statement.type !== 'ExpressionStatement' ||
        !('directive' in statement)
      )
        break;
      if (statement.directive === 'use strict') {
        strict = true;
        break;
      }
    }
  }
  strictBodies.set(body, strict);
  return strict;
}

/** Whether a node's code is strict: the program or an enclosing function says so, or a class body encloses it. */
function isStrict(ast: Program, ancestors: readonly Node[]): boolean {
  return (
    hasUseStrict(ast) ||
    ancestors.some((node) => {
      const parent = node as AnyNode;
      return (
        parent.type === 'ClassBody' ||
        (isFunction(parent) && hasUseStrict(parent.body))
      );
    })
  );
}

function spanOf(node: Node): number {
  return node.end - node.start;
}

/**
 * Open a body after its directive prologue, which may end without a
 * terminator of its own, with `declaration`; and close it at `end` with
 * `closing` when given.
 */
function declareAfterDirectives(
  edits: SourceEdits,
  statements: readonly AnyNode[],
  start: number,
  declaration: string,
  end?: number,
  closing = ''
): void {
  let at = start;
  for (const statement of statements) {
    if (statement.type !== 'ExpressionStatement' || !('directive' in statement))
      break;
    at = statement.end;
  }
  const opening = at === start ? declaration : `;${declaration}`;
  if (end === undefined) {
    // Outside every node's opener at this offset, but inside the frame a
    // body's edges declare there (`POSITIVE_INFINITY`), which it may read.
    edits.insert(at, opening, Number.MAX_SAFE_INTEGER);
    return;
  }
  // A body's edges hold every declaration made after them at one offset.
  // There a closer sorts before an opener: an empty body takes both as one.
  if (at === end) {
    edits.insert(at, opening + closing, Number.POSITIVE_INFINITY);
    return;
  }
  edits.insert(at, opening, Number.POSITIVE_INFINITY);
  edits.insert(end, closing, Number.POSITIVE_INFINITY, SourceEditKind.End);
}
/**
 * The merges that taint what code the dry run skips could write, folded
 * over every callee it runs, within a budget of folding work and merge text.
 */
function writeMerges(
  ast: Program,
  program: string,
  scopes: Scopes,
  edits: SourceEdits,
  api: string
) {
  const programCallees = calleeIndex(ast, scopes);
  const writesOf = writeScanner(scopes);
  /** Folding work and merge text the instrumentation may spend before what skipped code writes is left to the runtime. */
  const budget = {
    work: MERGE_WORK,
    bytes: MERGE_BYTES + program.length * 8,
  };
  const halting = `() => { ${api}.ev(); }`;
  const sourcesOf = new WeakMap<Node, Binding[] | null>();
  /**
   * The bindings an expression's value may be reached through: every name
   * it references outside the functions in it. Null when it may hold what
   * no name reaches: the result of a program function, or of a method a
   * program callee may answer.
   */
  const defSources = (expression: AnyNode): Binding[] | null => {
    const cached = sourcesOf.get(expression);
    if (cached !== undefined) return cached;
    const found = new Set<Binding>();
    let reachable = true;
    ancestor(expression, {
      Identifier(node, _state, ancestors) {
        if (
          ancestors.slice(0, -1).some((parent) => isCallee(parent as AnyNode))
        )
          return;
        const parent = ancestors.at(-2) as AnyNode | undefined;
        const binding = scopes.resolve(node.name, node);
        if (binding.scope === undefined) {
          // A tool result is the run's own; nothing of the program aliases it.
          if (node.name === TOOLS_PARAMETER) return;
          // A built-in's static method (`Object.entries(o)`) yields what its arguments reach.
          const call = ancestors.at(-3) as AnyNode | undefined;
          if (
            parent?.type === 'MemberExpression' &&
            parent.object === node &&
            (call?.type === 'CallExpression' ||
              call?.type === 'NewExpression') &&
            call.callee === parent
          )
            return;
        }
        if (
          (parent?.type === 'CallExpression' ||
            parent?.type === 'NewExpression') &&
          parent.callee === node
        ) {
          if (binding.scope !== undefined) reachable = false;
          return;
        }
        found.add(binding);
      },
      ThisExpression(_node, _state, ancestors) {
        if (
          !ancestors.slice(0, -1).some((parent) => isCallee(parent as AnyNode))
        )
          found.add(THIS);
      },
      CallExpression(node, _state, ancestors) {
        if (
          ancestors.slice(0, -1).some((parent) => isCallee(parent as AnyNode))
        )
          return;
        const { callee } = node;
        if (
          callee.type === 'MemberExpression' &&
          (callee.computed ||
            programCallees.hasMethod(propertyName(callee) ?? '*'))
        )
          reachable = false;
      },
    });
    const sources = reachable ? [...found] : null;
    sourcesOf.set(expression, sources);
    return sources;
  };
  /** What a call hands the parameters of a function literal among its arguments, or null when a program callee may call it with anything. */
  const handedSources = (call: AnyNode | undefined): AnyNode[] | null => {
    if (call?.type !== 'CallExpression' && call?.type !== 'NewExpression')
      return null;
    const { callee } = call;
    const others = call.arguments.map((argument) =>
      argument.type === 'SpreadElement' ? argument.argument : argument
    );
    if (callee.type === 'Identifier')
      return scopes.resolve(callee.name, call).scope === undefined
        ? others
        : null;
    if (
      callee.type === 'MemberExpression' &&
      !callee.computed &&
      !programCallees.hasMethod(propertyName(callee) ?? '*')
    )
      return [callee.object, ...others];
    return null;
  };
  interface FoldScope {
    /** Whether a binding is the folded code's own, so a write to it ends with that code. */
    local: (binding: Binding) => boolean;
    /** The nodes whose parameters callers hand: a callee's own. */
    owners: ReadonlySet<Node>;
  }
  const sizeOf = (writes: ReadonlyWrites) => {
    let size = writes.names.size + writes.roots.size + writes.mutations.size;
    for (const called of writes.reads.values()) size += called.size + 1;
    return (
      size +
      Number(writes.opaque) +
      Number(writes.throughParameters) +
      Number(writes.exceeded)
    );
  };
  /**
   * Fold what `scanned` writes, and every callee it runs, into what is
   * visible past the code: a write to one of its own bindings ends there,
   * unless the binding may hold an object something outside reaches, which
   * the write lands in instead.
   */
  const fold = (
    scanned: ReadonlyWrites,
    scope: FoldScope,
    summaryOf: (callee: Callee) => ReadonlyWrites
  ): Writes => {
    const out = emptyWrites();
    const spend = (amount: number) => {
      budget.work -= amount;
      if (budget.work < 0) out.exceeded = true;
      return !out.exceeded;
    };
    const expand = (binding: Binding): Binding[] => {
      if (!scope.local(binding)) return [binding];
      const reached: Binding[] = [];
      const seen = new Set([binding]);
      const queue = [binding];
      while (queue.length > 0) {
        const next = queue.pop()!;
        if (!scope.local(next)) {
          reached.push(next);
          continue;
        }
        let defs: readonly AnyNode[] | null = next.defs;
        if (next.parameter) {
          if (next.scope && scope.owners.has(next.scope)) {
            out.throughParameters = true;
            continue;
          }
          defs = handedSources(next.handedTo);
        } else if (next.unknown) defs = null;
        if (defs === null) {
          out.opaque = true;
          continue;
        }
        for (const def of defs) {
          const sources = defSources(def);
          if (sources === null) {
            out.opaque = true;
            continue;
          }
          for (const source of sources) {
            if (seen.has(source)) continue;
            seen.add(source);
            queue.push(source);
          }
        }
      }
      return reached;
    };
    const flat = (writes: ReadonlyWrites) => {
      if (!spend(sizeOf(writes))) return;
      for (const name of writes.names)
        if (!scope.local(name)) out.names.add(name);
      for (const root of writes.roots)
        for (const reached of expand(root)) out.roots.add(reached);
      for (const [root, called] of writes.reads)
        for (const reached of expand(root)) addTo(out.reads, reached, called);
      for (const { owner, method, targets } of writes.mutations.values()) {
        const kept = targets.flatMap(expand);
        if (kept.length === 0) continue;
        const named = owner !== undefined && !scope.local(owner);
        addMutation(out, {
          owner: named ? owner : undefined,
          method: named ? method : undefined,
          targets: kept,
        });
      }
      if (writes.opaque) out.opaque = true;
      if (writes.throughParameters) out.throughParameters = true;
      if (writes.exceeded) out.exceeded = true;
    };
    const absorb = (callee: Callee, targets: ReadonlySet<Binding>) => {
      const summary = summaryOf(callee);
      flat({ ...summary, throughParameters: false });
      if (summary.throughParameters)
        for (const target of targets)
          for (const reached of expand(target)) out.roots.add(reached);
    };
    flat(scanned);
    for (const [callee, targets] of scanned.calls) absorb(callee, targets);
    for (const [method, targets] of scanned.methods)
      for (const callee of programCallees.methodsNamed(method))
        absorb(callee, targets);
    for (const name of scanned.accessed) {
      for (const callee of programCallees.accessorsNamed(name)) {
        // An accessor that writes through its parameter writes the value assigned, which the merge cannot name.
        if (summaryOf(callee).throughParameters) out.opaque = true;
        absorb(callee, new Set());
      }
    }
    return out;
  };
  const scans = new Map<Callee, ReadonlyWrites>();
  /** What a callee's own code writes: a function's parameters and body, a class's constructor and instance fields. */
  const scanOf = (callee: Callee): ReadonlyWrites => {
    let writes = scans.get(callee);
    if (writes) return writes;
    if (isFunction(callee)) {
      writes = joinWrites([...callee.params, callee.body].map(writesOf));
    } else {
      const superWrites = emptyWrites();
      const { superClass } = callee;
      if (superClass?.type === 'Identifier') {
        const binding = scopes.resolve(superClass.name, callee);
        const resolved = staticCallee(binding);
        if (resolved) addTo(superWrites.calls, resolved, []);
        else if (binding.scope !== undefined) superWrites.opaque = true;
      } else if (superClass) superWrites.opaque = true;
      const parts: ReadonlyWrites[] = [superWrites];
      for (const element of callee.body.body) {
        if (
          element.type === 'MethodDefinition' &&
          element.kind === 'constructor'
        )
          parts.push(writesOf(element.value));
        else if (
          element.type === 'PropertyDefinition' &&
          !element.static &&
          element.value
        )
          parts.push(writesOf(element.value));
      }
      writes = joinWrites(parts);
    }
    scans.set(callee, writes);
    return writes;
  };
  const owners = (callee: Callee): ReadonlySet<Node> => {
    if (isFunction(callee)) return new Set([callee]);
    const constructor = callee.body.body.find(
      (element) =>
        element.type === 'MethodDefinition' && element.kind === 'constructor'
    );
    return new Set<Node>(
      constructor?.type === 'MethodDefinition'
        ? [callee, constructor.value]
        : [callee]
    );
  };
  const summaries = new Map<Callee, Writes>();
  /**
   * What running a callee writes, its callees folded in. The callees that
   * reach each other are summarized together, to a fixpoint, so an argument
   * one call hands on reaches every body that writes through it.
   */
  const summaryOf = (callee: Callee): Writes => {
    const done = summaries.get(callee);
    if (done) return done;
    const group: Callee[] = [];
    const seen = new Set([callee]);
    const stack = [callee];
    while (stack.length > 0) {
      const next = stack.pop()!;
      group.push(next);
      const scanned = scanOf(next);
      const reached = [
        ...scanned.calls.keys(),
        ...[...scanned.methods.keys()].flatMap(programCallees.methodsNamed),
        ...[...scanned.accessed].flatMap(programCallees.accessorsNamed),
      ];
      for (const other of reached) {
        if (seen.has(other) || summaries.has(other)) continue;
        seen.add(other);
        stack.push(other);
      }
    }
    const working = new Map(group.map((member) => [member, emptyWrites()]));
    const lookup = (member: Callee) =>
      summaries.get(member) ?? working.get(member)!;
    for (let changed = true; changed;) {
      changed = false;
      for (const member of group) {
        const before = working.get(member)!;
        const memberOwners = owners(member);
        const after = fold(
          scanOf(member),
          {
            local: (binding) =>
              binding.scope !== undefined && within(binding.scope, [member]),
            owners: memberOwners,
          },
          lookup
        );
        working.set(member, after);
        if (sizeOf(after) !== sizeOf(before) && !after.exceeded) changed = true;
      }
    }
    for (const [member, writes] of working) summaries.set(member, writes);
    return summaries.get(callee)!;
  };
  const shared = new WeakMap<Node, Map<string, string>>();
  /** The block a merge built at `site` can be declared in once and shared by every site there that builds the same one. */
  const sharedScope = (site: Node): AnyNode | undefined => {
    for (
      let node = scopes.parent(site) as AnyNode | undefined;
      node;
      node = scopes.parent(node) as AnyNode | undefined
    ) {
      if (node.type === 'Program' || node.type === 'BlockStatement')
        return node;
      if (isFunction(node) || scopes.declares(node)) return undefined;
    }
    return undefined;
  };
  /**
   * The merge for what `nodes` could write, run where `site` is (the
   * bindings the site's own scope declares are the code's), as a thunk
   * expression, or '' when it writes nothing the program can read. A write
   * the thunk cannot name where it runs (a binding out of scope there, or
   * shadowed), or one past the budget, halts the record instead.
   */
  const mergeFor = (
    nodes: readonly AnyNode[],
    site: Node,
    scanned?: ReadonlyWrites
  ): string => {
    const own = scanned ?? joinWrites(nodes.map(writesOf));
    const writes = fold(
      own,
      {
        local: (binding) =>
          binding.scope !== undefined &&
          (binding.scope === site || within(binding.scope, nodes)),
        owners: new Set(),
      },
      summaryOf
    );
    if (writes.exceeded) return halting;
    const from = scopes.parent(site) ?? site;
    const visible = (binding: Binding) =>
      binding === THIS || scopes.resolve(binding.name, from) === binding;
    const names = new Set(writes.names);
    // Code the dry run cannot resolve may write anything in scope.
    if (writes.opaque)
      for (const binding of scopes.visible(from)) names.add(binding);
    const marked = (binding: Binding) =>
      names.has(binding) || writes.roots.has(binding);
    /**
     * A binding the merge may reach before its declaration ran: nothing
     * wrote it then, and reading it throws. In the merge's own function
     * the merge always runs first, so it leaves the binding out; from a
     * nested function, or a switch case another case declares into, it
     * may or may not, so it reaches the binding only if it can.
     */
    const dead = (binding: Binding, statement: string): string => {
      const { initializedAt, scope } = binding;
      if (initializedAt === undefined || scope === undefined) return statement;
      let crosses = scope.type === 'SwitchStatement';
      if (!crosses && site.start >= initializedAt) return statement;
      for (
        let node: Node | undefined = site;
        node && node !== scope && !crosses;
        node = scopes.parent(node)
      )
        crosses = isFunction(node as AnyNode);
      return crosses ? `try { ${statement} } catch {}` : '';
    };
    let unnamed = false;
    const statements: string[] = [];
    const emit = (binding: Binding, statement: string) => {
      const reached = binding === THIS ? statement : dead(binding, statement);
      if (reached !== '') statements.push(reached);
    };
    for (const binding of names) {
      if (binding === THIS) continue;
      const { name } = binding;
      if (!visible(binding)) unnamed = true;
      // A global is tainted through the global object, where a read of it
      // may not exist or may not take a write.
      else if (binding.scope === undefined)
        statements.push(
          `${api}.Tg(() => ${name}, (${api}_g) => { ${name} = ${api}_g; });`
        );
      else
        emit(
          binding,
          binding.constant
            ? `${api}.U(${name});`
            : `${name} = ${api}.T(${name});`
        );
    }
    for (const binding of writes.roots) {
      if (names.has(binding)) continue;
      if (!visible(binding)) unnamed = true;
      else if (binding === THIS || binding.scope !== undefined)
        emit(binding, `${api}.U(${binding.name});`);
      else statements.push(`${api}.Ug(() => ${binding.name});`);
    }
    for (const [binding, called] of writes.reads) {
      if (marked(binding) || (binding !== THIS && binding.scope === undefined))
        continue;
      if (!visible(binding)) unnamed = true;
      else
        emit(
          binding,
          `${api}.Ur(${binding.name}, ${JSON.stringify([...called])});`
        );
    }
    for (const { owner, method, targets } of writes.mutations.values()) {
      const kept = targets.filter(
        (target) =>
          !marked(target) && (target === THIS || target.scope !== undefined)
      );
      if (kept.length === 0) continue;
      if (!kept.every(visible)) {
        unnamed = true;
        continue;
      }
      const ready = (binding: Binding) =>
        binding === THIS || dead(binding, '.') === '.';
      // An owner the program did not declare is a global (`Object`), read as is.
      const named =
        owner !== undefined &&
        method !== undefined &&
        (owner.scope === undefined ? owner !== THIS : visible(owner)) &&
        ready(owner);
      const mutation = (reached: readonly Binding[]) =>
        `${api}.Ua(${named ? owner.name : 'undefined'}, ${JSON.stringify(named ? method : null)}, ${reached.map((target) => target.name).join(', ')});`;
      const now = kept.filter(ready);
      if (now.length > 0) statements.push(mutation(now));
      for (const target of kept)
        if (!ready(target)) emit(target, mutation([target]));
    }
    if (unnamed) return halting;
    if (statements.length === 0) return '';
    const merge = `() => { ${statements.join(' ')} }`;
    const block = sharedScope(site);
    const declaredHere = block ? shared.get(block) : undefined;
    const existing = declaredHere?.get(merge);
    if (existing) return existing;
    if (merge.length > budget.bytes) return halting;
    budget.bytes -= merge.length;
    if (!block) return merge;
    const name = `${api}_W${block.start}_${declaredHere?.size ?? 0}`;
    if (declaredHere) declaredHere.set(merge, name);
    else shared.set(block, new Map([[merge, name]]));
    declareAfterDirectives(
      edits,
      block.type === 'Program' || block.type === 'BlockStatement'
        ? block.body
        : [],
      block.type === 'Program' ? 0 : block.start + 1,
      `const ${name} = ${merge};`
    );
    return name;
  };
  /**
   * The merge for a statement a break or continue may leave, or a loop's
   * end, declared once in a block around the statement so every exit and
   * the end share it; the name, or '' when it writes nothing.
   */
  const hoisted = new WeakMap<Node, string>();
  const hoistedMerge = (
    target: AnyNode,
    ancestors: readonly Node[]
  ): string => {
    let name = hoisted.get(target);
    if (name !== undefined) return name;
    const merge = mergeFor([target], target);
    name = merge === '' ? '' : `${api}_M${target.start}`;
    hoisted.set(target, name);
    if (name !== '') {
      const statement = wrappableStatement(target, ancestors);
      // Outside the try/finally the guard wraps the statement in, so the
      // finalizer reads the name; a block, so an unbraced arm stays one statement.
      const span = spanOf(statement) + 4;
      edits.insert(statement.start, `{ const ${name} = ${merge}; `, span);
      edits.insert(statement.end, ' }', span, SourceEditKind.End);
    }
    return name;
  };
  /** The merge for the rest of a function a return leaves, declared once in its body; '' when it writes nothing. */
  const functionMerge = (fn: FunctionNode): string => {
    let name = hoisted.get(fn);
    if (name !== undefined) return name;
    const merge = mergeFor([fn.body], fn.body);
    name = merge === '' ? '' : `${api}_M${fn.start}`;
    hoisted.set(fn, name);
    // A return statement sits in a block body.
    if (name !== '' && fn.body.type === 'BlockStatement') {
      declareAfterDirectives(
        edits,
        fn.body.body,
        fn.body.start + 1,
        `const ${name} = ${merge};`
      );
    }
    return name;
  };
  return { mergeFor, hoistedMerge, functionMerge };
}

/**
 * The taint instrumentation: every branch test, loop test, comparison,
 * conversion, member read, call, and write is routed through the prelude so
 * a value a tool result could reach carries taint, and a write made while
 * control depends on taint is tainted. When a tainted decision closes, what
 * the arms the dry run skipped could have written is tainted too. Every
 * edit is semantics-preserving on untainted values: no operand that may
 * contain `await` is wrapped in a function, and every statement stays on
 * its line. The text between a node and its children (grouping
 * parentheses, the operator) is replaced along with the wrapper, so
 * parentheses stay balanced. Each `tools` read the source marks goes
 * through the site helper with its site and the frame it runs in.
 */
export function dryRunEdits(
  { script: { program, ast }, sites, globals }: DryRunSource,
  edits: SourceEdits,
  names: DryRunNames
): void {
  const { api } = names;
  // Registered first, so every rewrite around a read encloses it.
  ancestor(ast, {
    Identifier(node, _state, ancestors) {
      const site = sites.get(node.start);
      if (site === undefined) return;
      edits.replace(
        node.start,
        node.end,
        `${names.site}(${site}, ${TOOLS_PARAMETER}, ${dryRunFrameName(ancestors, api)})`
      );
    },
  });
  const scopes = new Scopes(ast, globals);
  // The program runs inside the envelope's arrow, so any declaration of a
  // name in it, and each global Bun declares ahead of it, names the
  // program's own binding.
  const runName: RunName = (name, at) =>
    scopes.resolve(name, at).scope === undefined;
  /**
   * Nodes whose reference, not value, their parent consumes: a write
   * target, a deleted member, a callee, a tag. None is wrapped, since a wrap
   * hands the parent a value. A chain that ends on a member (`(o?.f)()`)
   * is a reference too: its member keeps the receiver.
   */
  const references = new WeakSet<Node>();
  const reference = (node: AnyNode) => {
    if (node.type === 'ChainExpression') {
      if (node.expression.type !== 'MemberExpression') return;
      references.add(node.expression);
    }
    references.add(node);
  };
  /** A write target, with every reference a pattern inside it assigns (`[o.n] = ...`). */
  const addTarget = (target: AnyNode | null | undefined) =>
    visitPattern(target, (node) => references.add(node));
  ancestor(ast, {
    AssignmentExpression(node) {
      addTarget(node.left);
    },
    UpdateExpression(node) {
      references.add(node.argument);
    },
    UnaryExpression(node) {
      if (node.operator === 'delete') reference(node.argument);
    },
    ForInStatement(node) {
      addTarget(node.left);
    },
    ForOfStatement(node) {
      addTarget(node.left);
    },
    CallExpression(node) {
      reference(node.callee);
    },
    NewExpression(node) {
      references.add(node.callee);
    },
    TaggedTemplateExpression(node) {
      reference(node.tag);
    },
  });
  /**
   * Bun's copies of the program's functions to the global object
   * (`this.f = f`), ahead of every statement of the program: a write of
   * the program's own function before anything has run, which no hook
   * needs to see.
   */
  const globalCopies = new WeakSet<Node>();
  for (const statement of ast.body) {
    const copy =
      statement.type === 'ExpressionStatement'
        ? statement.expression
        : undefined;
    if (
      copy?.type !== 'AssignmentExpression' ||
      copy.operator !== '=' ||
      copy.left.type !== 'MemberExpression' ||
      copy.left.object.type !== 'ThisExpression' ||
      copy.left.computed ||
      copy.left.property.type !== 'Identifier' ||
      copy.right.type !== 'Identifier' ||
      copy.right.name !== copy.left.property.name ||
      scopes.resolve(copy.right.name, copy).callee?.type !==
        'FunctionDeclaration'
    )
      break;
    globalCopies.add(copy);
  }

  /** Open `node` before its first child and close it after its last. */
  const open = (node: Node, first: Node, text: string) =>
    edits.replace(node.start, first.start, text, {
      kind: SourceEditKind.Start,
      span: spanOf(node),
    });
  const close = (node: Node, last: Node, text: string) =>
    edits.replace(last.end, node.end, text, {
      kind: SourceEditKind.End,
      span: spanOf(node),
    });
  const blockify = (statement: AnyNode) => {
    if (statement.type === 'BlockStatement') return;
    const span = spanOf(statement) + 2;
    edits.insert(statement.start, '{ ', span);
    edits.insert(statement.end, ' }', span, SourceEditKind.End);
  };
  /** Tick each run of a loop's body. */
  const tickBody = (body: AnyNode) => {
    const text = `${api}.tick();`;
    if (body.type === 'BlockStatement') {
      edits.insert(body.start + 1, text, spanOf(body));
    } else {
      blockify(body);
      edits.insert(body.start, text, spanOf(body) + 1);
    }
  };
  /** Run `finallyText` however control leaves the statement. */
  const withFinally = (
    node: AnyNode,
    ancestors: readonly Node[],
    finallyText: string
  ) => {
    const statement = wrappableStatement(node, ancestors) as AnyNode;
    const span = spanOf(statement) + 3;
    edits.insert(statement.start, 'try { ', span);
    edits.insert(
      statement.end,
      ` } finally { ${finallyText} }`,
      span,
      SourceEditKind.End
    );
  };
  const { mergeFor, hoistedMerge, functionMerge } = writeMerges(
    ast,
    program,
    scopes,
    edits,
    api
  );
  const mergeArgument = (merge: string): string =>
    merge === '' ? '' : `, ${merge}`;
  const wrapArguments = (args: AnyNode[], frame: string) => {
    for (const argument of args) {
      if (argument.type === 'SpreadElement') {
        edits.wrap(argument.argument, `${api}.ws(${frame}, ${api}.sp((`, ')))');
      } else {
        edits.wrap(argument, `${api}.wa(${frame}, (`, '))');
      }
    }
  };
  const argumentList = (
    node: AnyNode,
    calleeEnd: number,
    args: AnyNode[],
    before: string,
    after: string
  ) => {
    if (args.length === 0) {
      edits.replace(calleeEnd, node.end, `${before}[]${after})`, {
        kind: SourceEditKind.End,
        span: spanOf(node),
      });
    } else {
      edits.replace(calleeEnd, args[0]!.start, `${before}[`);
      close(node, args.at(-1)!, `]${after})`);
    }
  };
  /** Function bodies, and the program, that read a name the dry envelope binds unlike the real one. */
  const envelopeReaders = new WeakSet<Node>();
  const heritage = (node: ClassNode) => {
    if (node.superClass) edits.wrap(node.superClass, `${api}.hx((`, '))');
  };
  /** A name the envelope binds (`__script_tools`) trips the horizon on entry to the body that reads or writes it. */
  const envelopeName = (
    node: Identifier,
    _state: unknown,
    ancestors: readonly Node[]
  ) => {
    if (node.name !== '__script_tools') return;
    if (!runName(node.name, node)) return;
    let reader = ancestors[0]!;
    for (const enclosing of ancestors.slice(0, -1))
      if (isFunction(enclosing as AnyNode)) reader = enclosing;
    envelopeReaders.add(reader);
  };
  /** Function bodies, and the program, that mark the run (`mt`) on entry. */
  const markedBodies = new WeakSet<Node>();
  /**
   * Mark the run before the function `ancestors` ends in can exist. The
   * engine binds a parameter, defaults included, before the body runs, so
   * a parameter that `misbinds` is marked where the function is made: ahead
   * of the statement that makes it, or, for a declaration the engine
   * hoists, on entry to the body that holds it. A static block runs while
   * its class is made, so what it hoists is marked before that.
   */
  const markCreation = (ancestors: readonly Node[]) => {
    for (let index = ancestors.length - 1; index > 0; index--) {
      const node = ancestors[index]!;
      if (node.type === 'FunctionDeclaration') {
        let owner = index - 1;
        while (
          owner > 0 &&
          !isFunction(ancestors[owner] as AnyNode) &&
          ancestors[owner]!.type !== 'StaticBlock'
        )
          owner--;
        if (ancestors[owner]!.type !== 'StaticBlock') {
          markedBodies.add(ancestors[owner]!);
          return;
        }
        index = owner;
        continue;
      }
      const parent = ancestors[index - 1]! as AnyNode;
      if (
        parent.type === 'Program' ||
        parent.type === 'BlockStatement' ||
        parent.type === 'StaticBlock' ||
        (parent.type === 'SwitchCase' && parent.test !== node)
      ) {
        edits.insert(node.start, `;${api}.mt();`, spanOf(node) + 4);
        return;
      }
    }
  };
  /**
   * The text that opens and closes a body (`owner`'s, its statements in
   * `scope`): its frame, inside a `try` whose `catch` hands what leaves the
   * body to `caught`, so a stack overflow trips the horizon at the innermost
   * activation it unwinds, before an executor, an async body, or a reaction
   * swallows it. A body a block would change trips the horizon on entry.
   */
  const bodyEdges = (
    owner: Node,
    scope: Node,
    frame: string
  ): [string, string] => {
    const declaration = `const ${frame}${envelopeReaders.has(owner) ? ` ${api}.hz("envelope");` : ''}`;
    return scopes.blockSafe(scope)
      ? [
          `try { ${declaration}`,
          `} catch (${api}_e) { ${api}.st.thrown ??= ${api}_e; throw ${api}.caught(${api}_e, false); }`,
        ]
      : [`${declaration} ${api}.hz("block");`, ''];
  };
  /**
   * The merge a function runs where it hands control back (an await, a
   * yield, a return, its end) once it diverged: a throw may have cut it
   * short there, and an async body's caller, a reaction's next one, or a
   * try's handler goes on without what the rest of it wrote. '' when it
   * writes nothing.
   */
  const cutMerge = (fn: FunctionNode): string =>
    fn.body.type === 'BlockStatement'
      ? functionMerge(fn)
      : mergeFor([fn.body], fn.body);
  const functionBody = (node: FunctionNode, ancestors: readonly Node[]) => {
    const frame = frameName(api, functionDepth(ancestors) + 1);
    const { body } = node;
    const [opening, closing] = bodyEdges(
      node,
      body,
      `${frame} = ${api}.frame(${frameName(api, frameDepth(ancestors))});${markedBodies.has(node) ? ` ${api}.mt();` : ''}`
    );
    if (node.params.some(misbinds)) markCreation(ancestors);
    const merge = cutMerge(node);
    if (body.type === 'BlockStatement') {
      // The declaration follows the directive prologue, and precedes every
      // statement that opens at the same offset (a loop or branch guard's
      // `try {`), or the guard's `finally` reads the frame out of its scope.
      declareAfterDirectives(
        edits,
        body.body,
        body.start + 1,
        opening,
        body.end - 1,
        closing
      );
      if (merge !== '')
        edits.insert(
          body.end - 1,
          `;${api}.cut(${frame}, undefined, ${merge});`,
          spanOf(body),
          SourceEditKind.End
        );
      return;
    }
    // An expression body becomes a block that returns it; the text after
    // the arrow up to the body (whitespace, a grouping parenthesis) goes.
    const arrow = arrowBodyStart(
      program,
      node.params.at(-1)?.end ?? node.start
    );
    const [head, tail] =
      merge === '' ? ['(', ')'] : [`${api}.cut(${frame}, (`, `), ${merge})`];
    edits.replace(arrow, body.start, ` { ${opening} return ${head}`, {
      kind: SourceEditKind.Start,
      span: spanOf(body) + 1,
    });
    edits.replace(body.end, node.end, `${tail}; ${closing} }`, {
      kind: SourceEditKind.End,
      span: spanOf(body) + 1,
    });
  };
  /**
   * Tick every iteration, release the loop's control taint when it ends
   * (tainting what the body could write when it ran over an unknown), and
   * route its test (`loop`) or iterable (`iter`) through the prelude.
   */
  const loopGuard = (
    node: LoopNode,
    ancestors: readonly Node[],
    route: 'loop' | 'iter',
    operand: AnyNode | null | undefined
  ) => {
    const frame = dryRunFrameName(ancestors, api);
    tickBody(node.body);
    const merge = hoistedMerge(node, ancestors);
    withFinally(
      node,
      ancestors,
      `${api}.x(${frame}, ${node.start}${merge === '' ? '' : `, ${merge}`})`
    );
    if (operand) {
      // A head that `misbinds` is marked once its iterable is in hand,
      // before the first binding runs its defaults.
      const head = 'left' in node ? node.left : undefined;
      const [mark, unmark] = misbinds(
        head?.type === 'VariableDeclaration' ? head.declarations[0]?.id : head
      )
        ? [`${api}.mt(`, ')']
        : ['', ''];
      edits.wrap(
        operand,
        `${api}.${route}(${frame}, ${node.start}, ${mark}`,
        `${unmark})`
      );
    }
  };
  const loopExit = (
    node: Extract<AnyNode, { type: 'BreakStatement' | 'ContinueStatement' }>,
    _state: unknown,
    ancestors: readonly Node[]
  ) => {
    const target = exitTarget(
      ancestors,
      node.label?.name,
      node.type === 'BreakStatement'
    );
    if (!target) return;
    const merge = hoistedMerge(target.node, target.ancestors);
    if (merge === '') return;
    edits.insert(
      node.start,
      `${api}.k(${dryRunFrameName(ancestors, api)}, ${merge}); `,
      spanOf(node) + 1
    );
  };
  /** The function a return leaves, and the merge for what the rest of it could write, as an argument. */
  const returnMerge = (ancestors: readonly Node[]): string => {
    for (let index = ancestors.length - 2; index >= 0; index--) {
      const node = ancestors[index]! as AnyNode;
      if (isFunction(node)) {
        const merge = functionMerge(node);
        return merge === '' ? '' : `, ${merge}`;
      }
    }
    return '';
  };
  /**
   * Wrap where a function hands control back mid-body, `operand` the value
   * it hands; a bare `yield` hands one at `bare` past its start.
   */
  const handBack = (
    operand: AnyNode,
    ancestors: readonly Node[],
    bare?: number
  ) => {
    const depth = frameDepth(ancestors);
    if (depth === 0 || depth !== functionDepth(ancestors)) return;
    let fn: FunctionNode | undefined;
    for (let index = ancestors.length - 2; index >= 0 && !fn; index--) {
      const node = ancestors[index]! as AnyNode;
      if (isFunction(node)) fn = node;
    }
    const merge = cutMerge(fn!);
    if (merge === '') return;
    const frame = frameName(api, depth);
    if (bare === undefined)
      edits.wrap(operand, `${api}.cut(${frame}, (`, `), ${merge})`);
    else
      edits.insert(
        operand.start + bare,
        ` ${api}.cut(${frame}, undefined, ${merge})`,
        0
      );
  };
  const memberKey = (member: MemberExpression): string =>
    member.computed ? '' : JSON.stringify(propertyName(member));
  const isPlainMember = (member: MemberExpression) =>
    member.object.type !== 'Super' &&
    member.property.type !== 'PrivateIdentifier';
  /** The returns of each try body that leave it from inside a function. */
  const tryExits = new Map<Node, ReturnStatement[]>();

  ancestor(ast, {
    Program(node) {
      const [opening, closing] = bodyEdges(
        node,
        node,
        `${frameName(api, 0)} = ${api}.frame();${markedBodies.has(node) ? ` ${api}.mt();` : ''}`
      );
      // The closing goes on a line of its own, past a closing line comment.
      declareAfterDirectives(
        edits,
        node.body,
        0,
        opening,
        node.end,
        `\n${closing}`
      );
    },
    Identifier: envelopeName,
    // A name a pattern binds or assigns reaches the visitors only as one.
    Pattern(node, state, ancestors) {
      if (node.type === 'Identifier') envelopeName(node, state, ancestors);
    },
    WithStatement(node) {
      // The program runs sloppy, so `with` may rebind any name, the
      // instrumentation's own included: the horizon comes before its object.
      edits.wrap(node.object, `(${api}.hz("with"), `, ')');
    },
    ClassDeclaration: heritage,
    ClassExpression: heritage,
    FunctionDeclaration: functionBody,
    FunctionExpression: functionBody,
    ArrowFunctionExpression: functionBody,
    IfStatement(node, _state, ancestors) {
      const depth = frameDepth(ancestors);
      const frame = frameName(api, depth);
      // A guard: an arm the real run would not return from. Under a tainted
      // test the dry run skips it, so a result check does not end it, and
      // every call after is conditional. What the guard wrote before ending
      // the run is merged like any arm's writes: the world that took it goes
      // on in an enclosing `finally` or, as a divergence the handler rule
      // reads, in an enclosing `catch`.
      const inFunction = depth > 0;
      const guard = endsRun(node.consequent, inFunction, runName);
      const altGuard = node.alternate
        ? endsRun(node.alternate, inFunction, runName)
        : false;
      const arms = [
        node.consequent,
        ...(node.alternate ? [node.alternate] : []),
      ];
      const flags = altGuard ? `, ${guard}, true` : guard ? ', true' : '';
      // The decision is keyed by the statement, so a test that throws before
      // deciding leaves nothing for the `finally` to close.
      edits.wrap(
        node.test,
        `${api}.b(${frame}, ${node.start}, `,
        `${mergeArgument(mergeFor(arms, node)) || (flags ? ', undefined' : '')}${flags})`
      );
      blockify(node.consequent);
      if (node.alternate) blockify(node.alternate);
      withFinally(node, ancestors, `${api}.e(${frame}, ${node.start})`);
    },
    SwitchStatement(node, _state, ancestors) {
      const frame = dryRunFrameName(ancestors, api);
      const arms = node.cases.flatMap((switchCase) => switchCase.consequent);
      edits.wrap(
        node.discriminant,
        `${api}.b(${frame}, ${node.start}, `,
        `${mergeArgument(mergeFor(arms, node))})`
      );
      // A case expression decides too, and is evaluated only when the cases
      // before it did not match.
      for (const switchCase of node.cases) {
        if (switchCase.test) {
          edits.wrap(
            switchCase.test,
            `${api}.cs(${frame}, ${node.start}, (`,
            '))'
          );
        }
      }
      withFinally(node, ancestors, `${api}.e(${frame}, ${node.start})`);
    },
    // An expression's decision travels in the expression, read back before
    // the arm runs, so code the arm re-enters (a class field, a parameter
    // default) cannot overwrite it.
    ConditionalExpression(node, _state, ancestors) {
      const frame = dryRunFrameName(ancestors, api);
      open(node, node.test, `${api}.seq(${api}.v = ${api}.bq(${frame}, (`);
      edits.replace(
        node.test.end,
        node.consequent.start,
        `)${mergeArgument(mergeFor([node.consequent, node.alternate], node))}), ${api}.v.v ? ${api}.q(${api}.v, (`
      );
      edits.replace(
        node.consequent.end,
        node.alternate.start,
        `)) : ${api}.q(${api}.v, (`
      );
      close(node, node.alternate, ')))');
    },
    LogicalExpression(node, _state, ancestors) {
      const frame = dryRunFrameName(ancestors, api);
      const merge = mergeArgument(mergeFor([node.right], node));
      open(node, node.left, `${api}.seq(${api}.v = ${api}.bq(${frame}, (`);
      const keep = `${api}.q(${api}.v, ${api}.v.v)`;
      const arm = `${api}.q(${api}.v, (`;
      const branch =
        node.operator === '&&'
          ? `)${merge}), ${api}.v.v ? ${arm}`
          : node.operator === '||'
            ? `)${merge}), ${api}.v.v ? ${keep} : ${arm}`
            : `)${merge}), ${api}.v.v != null ? ${keep} : ${arm}`;
      edits.replace(node.left.end, node.right.start, branch);
      close(node, node.right, node.operator === '&&' ? `)) : ${keep})` : ')))');
    },
    WhileStatement(node, _state, ancestors) {
      loopGuard(node, ancestors, 'loop', node.test);
    },
    DoWhileStatement(node, _state, ancestors) {
      loopGuard(node, ancestors, 'loop', node.test);
    },
    ForStatement(node, _state, ancestors) {
      loopGuard(node, ancestors, 'loop', node.test);
    },
    ForInStatement(node, _state, ancestors) {
      loopGuard(node, ancestors, 'iter', node.right);
    },
    ForOfStatement(node, _state, ancestors) {
      loopGuard(node, ancestors, 'iter', node.right);
    },
    // A call whose promise goes straight into an await only the end of the
    // run follows on a rejection has that await as its one reaction.
    AwaitExpression(node, _state, ancestors) {
      const site = toolCallSite(node.argument, sites);
      if (site !== undefined && rejectionEndsRun(ancestors))
        edits.wrap(node.argument, `${api}.ex(`, `, ${site})`);
      handBack(node.argument, ancestors);
    },
    YieldExpression(node, _state, ancestors) {
      if (node.argument) handBack(node.argument, ancestors);
      else handBack(node, ancestors, 'yield'.length);
    },
    BreakStatement: loopExit,
    ContinueStatement: loopExit,
    VariableDeclarator(node) {
      if (node.init && node.id.type !== 'Identifier') {
        const [mark, unmark] = misbinds(node.id)
          ? [`${api}.mt(`, ')']
          : ['', ''];
        edits.wrap(
          node.init,
          `${api}.ds(${mark}(`,
          `)${unmark}, ${patternWidth(node.id)})`
        );
      }
    },
    AssignmentExpression(node, _state, ancestors) {
      if (globalCopies.has(node)) return;
      const frame = dryRunFrameName(ancestors, api);
      const { left, right, operator } = node;
      const logical =
        operator === '&&=' || operator === '||=' || operator === '??=';
      const test = operator === '??=' ? `${api}.v.v != null` : `${api}.v.v`;
      const keep = `${api}.q(${api}.v, ${api}.v.v)`;
      if (left.type === 'MemberExpression' && isPlainMember(left)) {
        const key = memberKey(left);
        const strict = isStrict(ast, ancestors) ? ', true' : '';
        if (operator === '=') {
          open(node, left.object, `${api}.set(${frame}, (`);
          if (left.computed) {
            edits.replace(left.object.end, left.property.start, '), (');
            edits.replace(left.property.end, right.start, '), (');
          } else {
            edits.replace(left.object.end, right.start, `), ${key}, (`);
          }
          close(node, right, `)${strict})`);
          return;
        }
        // The reference travels in the expression, like a decision: code
        // its own key or right side re-enters cannot overwrite it.
        const keyText = left.computed ? ')' : `), ${key}`;
        const keyEnd = left.computed ? left.property.end : left.object.end;
        open(
          node,
          left.object,
          logical
            ? `${api}.seq(${api}.v = ${api}.bm(${frame}, (`
            : `${api}.cset(${frame}, ${api}.cget((`
        );
        if (left.computed) {
          edits.replace(left.object.end, left.property.start, '), (');
        }
        if (!logical) {
          edits.replace(keyEnd, right.start, `${keyText}), (`);
          close(
            node,
            right,
            `), ${JSON.stringify(operator.slice(0, -1))}${strict})`
          );
          return;
        }
        const assign = `${api}.qs(${api}.v, (`;
        edits.replace(
          keyEnd,
          right.start,
          operator === '&&='
            ? `${keyText}), ${test} ? ${assign}`
            : `${keyText}), ${test} ? ${keep} : ${assign}`
        );
        close(
          node,
          right,
          operator === '&&=' ? `)${strict}) : ${keep})` : `)${strict}))`
        );
        return;
      }
      if (left.type === 'Identifier') {
        const { name } = left;
        // The engine names an anonymous function or class by the target as
        // written, parentheses included: it is assigned as written, and
        // replaced by an unknown when the write may not happen.
        const named = `${api}.wd(${frame}, ${api}.v${runName(name, left) ? ', true' : ''}) ? ${name} = ${api}.v : ${api}.v`;
        const anonymous = isAnonymousDefinition(right);
        if (operator === '=') {
          if (anonymous) {
            edits.wrap(node, `${api}.seq(${api}.v = (`, `), ${named})`);
            return;
          }
        } else if (logical) {
          const target = node.start === left.start ? name : `(${name})`;
          const [before, after] = anonymous
            ? [`${api}.seq(${api}.v = (${target} = (`, `)), ${named})`]
            : [`${target} = ${api}.w(${frame}, (`, '))'];
          open(
            node,
            right,
            `${api}.seq(${api}.v = ${api}.bq(${frame}, ${name}), ${test} ? ${operator === '&&=' ? '' : `${keep} : `}${api}.q(${api}.v, ${before}`
          );
          close(
            node,
            right,
            `${after})${operator === '&&=' ? ` : ${keep}` : ''})`
          );
          return;
        } else {
          open(
            node,
            right,
            `${name} = ${api}.w(${frame}, ${api}.bin(${name}, (`
          );
          close(node, right, `), ${JSON.stringify(operator.slice(0, -1))}))`);
          return;
        }
      }
      const pattern =
        left.type === 'ObjectPattern' || left.type === 'ArrayPattern';
      const [mark, unmark] = misbinds(left) ? [`${api}.mt(`, ')'] : ['', ''];
      edits.wrap(
        right,
        pattern
          ? `${api}.ds(${mark}${api}.w(${frame}, (`
          : `${api}.w(${frame}, (`,
        pattern ? `))${unmark}, ${patternWidth(left)})` : '))'
      );
    },
    ReturnStatement(node, _state, ancestors) {
      // The program's own return ends the run; a function's is a value its
      // caller reads, so under a tainted decision it is tainted like a
      // write, and the rest of the function the dry run skips is merged.
      if (functionDepth(ancestors) === 0) return;
      for (let index = ancestors.length - 2; index >= 0; index--) {
        const parent = ancestors[index]! as AnyNode;
        if (isFunction(parent)) break;
        if (
          parent.type === 'TryStatement' &&
          parent.block === ancestors[index + 1]
        )
          tryExits.set(parent, [...(tryExits.get(parent) ?? []), node]);
      }
      const frame = dryRunFrameName(ancestors, api);
      const merge = returnMerge(ancestors);
      if (node.argument) {
        edits.wrap(node.argument, `${api}.ret(${frame}, (`, `)${merge})`);
      } else {
        edits.insert(
          node.start + 'return'.length,
          ` ${api}.ret(${frame}, undefined${merge})`,
          0
        );
      }
    },
    UpdateExpression(node, _state, ancestors) {
      const frame = dryRunFrameName(ancestors, api);
      const { argument } = node;
      const op = JSON.stringify(node.operator);
      if (argument.type === 'Identifier') {
        const name = program.slice(argument.start, argument.end);
        const update = `${name} = ${api}.u(${frame}, ${api}.n(${name}), ${op})`;
        edits.replace(
          node.start,
          node.end,
          node.prefix
            ? `${api}.seq(${update})`
            : `${api}.seq(${api}.v = ${api}.n(${name}), ${name} = ${api}.u(${frame}, ${api}.v, ${op}), ${api}.v)`
        );
        return;
      }
      if (argument.type !== 'MemberExpression' || !isPlainMember(argument))
        return;
      open(node, argument.object, `${api}.mu(${frame}, (`);
      const strict = isStrict(ast, ancestors) ? ', true' : '';
      const tail = `, ${op}, ${node.prefix}${strict})`;
      if (argument.computed) {
        edits.replace(argument.object.end, argument.property.start, '), (');
        edits.replace(argument.property.end, node.end, `)${tail}`, {
          kind: SourceEditKind.End,
          span: spanOf(node),
        });
      } else {
        edits.replace(
          argument.object.end,
          node.end,
          `), ${memberKey(argument)}${tail}`,
          { kind: SourceEditKind.End, span: spanOf(node) }
        );
      }
    },
    CallExpression(node, _state, ancestors) {
      const { callee: written } = node;
      // acorn parses `import(x)` as its own node, so a callee is never `Import`.
      if (written.type === 'Super' || isToolsRooted(written, runName)) return;
      // A parenthesized chain ends before the call (`(o?.f)()`): the call
      // gets the member's receiver, and calls what the chain gave, even
      // when it short-circuited.
      const ended =
        written.type === 'ChainExpression' && references.has(written);
      const callee = ended ? written.expression : written;
      const frame = dryRunFrameName(ancestors, api);
      const args = node.arguments;
      const optionalCall = node.optional ? ', true' : '';
      // In an optional chain, the arguments (and a computed key) after a
      // link that may short-circuit are evaluated only once the link did
      // not: the value so far is parked in `v` and tested first.
      const V = `${api}.v`;
      const S = `${api}.S`;
      const lazyArgs = node.optional || (!ended && shortCircuits(callee));
      const [endedOpen, endedClose] = ended ? [`${api}.cr(`, ')'] : ['', ''];
      if (callee.type === 'Identifier' && callee.name === 'eval') {
        // A direct eval runs a string the instrumentation never saw.
        edits.wrap(node, `(${api}.ev(), `, ')');
      } else if (callee.type === 'MemberExpression' && isPlainMember(callee)) {
        const optionalMember = callee.optional ? ', true' : '';
        const lazyKey =
          callee.computed && (callee.optional || shortCircuits(callee.object));
        const refOpen = `${endedOpen}${lazyKey ? `(${V} = (` : `${api}.mg((`}`;
        open(
          node,
          callee.object,
          lazyArgs ? `(${V} = ${refOpen}` : `${api}.mc(${frame}, ${refOpen}`
        );
        let refClose = '';
        let calleeEnd = callee.end;
        if (callee.computed) {
          edits.replace(
            callee.object.end,
            callee.property.start,
            lazyKey
              ? `), ${api}.sv(${V}${optionalMember}) ? ${S} : ${api}.mg(${V}, (`
              : '), ('
          );
          refClose = `${lazyKey ? ')))' : `)${optionalMember})`}${endedClose}`;
          calleeEnd = callee.property.end;
        } else {
          edits.replace(
            callee.object.end,
            callee.end,
            `), ${memberKey(callee)}${optionalMember})${endedClose}`
          );
        }
        argumentList(
          node,
          calleeEnd,
          args,
          lazyArgs
            ? `${refClose}, ${api}.sm(${V}${optionalCall}) ? ${S} : ${api}.mc(${frame}, ${V}, `
            : `${refClose}, `,
          lazyArgs ? `${optionalCall})` : optionalCall
        );
      } else if (callee.type !== 'MemberExpression') {
        open(node, callee, lazyArgs ? `(${V} = (` : `${api}.call((`);
        argumentList(
          node,
          written.end,
          args,
          lazyArgs
            ? `), ${api}.sv(${V}${optionalCall}) ? ${S} : ${api}.call(${V}, `
            : '), ',
          lazyArgs ? ')' : optionalCall
        );
      }
      // A private or super method is called as written, which keeps its receiver.
      wrapArguments(args, frame);
    },
    NewExpression(node, _state, ancestors) {
      open(node, node.callee, `${api}.nw((`);
      argumentList(node, node.callee.end, node.arguments, '), ', '');
      wrapArguments(node.arguments, dryRunFrameName(ancestors, api));
    },
    ChainExpression(node) {
      if (!references.has(node)) edits.wrap(node, `${api}.ch((`, '))');
    },
    ArrayExpression(node) {
      const spreads = node.elements.filter(
        (element) => element?.type === 'SpreadElement'
      );
      if (spreads.length === 0) return;
      edits.wrap(node, `${api}.lit(${api}.sn, (`, '))');
      for (const spread of spreads) {
        edits.wrap(spread!.argument, `${api}.sp((`, '))');
      }
    },
    ObjectExpression(node) {
      const spreads = node.properties.filter(
        (property) => property.type === 'SpreadElement'
      );
      // A key computed from an unknown decides which keys the object has.
      const computed = node.properties.filter(
        (property): property is Property =>
          property.type === 'Property' && property.computed
      );
      if (spreads.length === 0 && computed.length === 0) return;
      edits.wrap(node, `${api}.lit(${api}.sn, (`, '))');
      for (const spread of spreads) {
        edits.wrap(spread.argument, `${api}.sp((`, '), true)');
      }
      for (const property of computed) {
        edits.wrap(property.key, `${api}.ck((`, '))');
      }
    },
    TemplateLiteral(node, _state, ancestors) {
      // A tag receives its interpolations as they are; only an untagged
      // template converts them to text.
      const parent = ancestors.at(-2) as AnyNode | undefined;
      if (parent?.type === 'TaggedTemplateExpression') return;
      for (const expression of node.expressions as AnyNode[]) {
        edits.wrap(expression, `${api}.s((`, '))');
      }
    },
    BinaryExpression(node) {
      if (node.left.type === 'PrivateIdentifier' || isNumberConstant(node))
        return;
      open(node, node.left, `${api}.bin((`);
      edits.replace(node.left.end, node.right.start, '), (');
      close(node, node.right, `), ${JSON.stringify(node.operator)})`);
    },
    UnaryExpression(node, _state, ancestors) {
      if (isNumberConstant(node)) return;
      const { argument } = node;
      if (node.operator === 'delete') {
        const target =
          argument.type === 'ChainExpression' ? argument.expression : argument;
        if (target.type !== 'MemberExpression' || !isPlainMember(target))
          return;
        const frame = dryRunFrameName(ancestors, api);
        const strict = isStrict(ast, ancestors);
        const flags = target.optional
          ? `, ${strict}, true`
          : strict
            ? ', true'
            : '';
        if (
          target.computed &&
          (target.optional || shortCircuits(target.object))
        ) {
          // The key is evaluated only once the object did not short-circuit;
          // a chain that did deletes nothing and is true.
          open(node, target.object, `(${api}.v = (`);
          edits.replace(
            target.object.end,
            target.property.start,
            `), ${api}.sv(${api}.v${target.optional ? ', true' : ''}) ? true : ${api}.del(${frame}, ${api}.v, (`
          );
          close(node, target.property, `)${strict ? ', true' : ''}))`);
          return;
        }
        open(node, target.object, `${api}.del(${frame}, (`);
        if (target.computed) {
          edits.replace(target.object.end, target.property.start, '), (');
          close(node, target.property, `)${flags})`);
        } else {
          edits.replace(
            target.object.end,
            node.end,
            `), ${memberKey(target)}${flags})`,
            { kind: SourceEditKind.End, span: spanOf(node) }
          );
        }
        return;
      }
      // `typeof` of a name no enclosing scope declares may be of a global
      // that does not exist, which is 'undefined' rather than an error; a
      // declared name resolves or, before its `let`, throws as written.
      if (
        node.operator === 'typeof' &&
        argument.type === 'Identifier' &&
        scopes.resolve(argument.name, node).scope === undefined
      ) {
        open(
          node,
          argument,
          `${api}.typeof(${JSON.stringify(argument.name)}, () => `
        );
        close(node, argument, ')');
        return;
      }
      open(node, argument, `${api}.un(${JSON.stringify(node.operator)}, (`);
      close(node, argument, '))');
    },
    MemberExpression(node) {
      if (
        references.has(node) ||
        !isPlainMember(node) ||
        isToolsRooted(node, runName)
      ) {
        return;
      }
      const optional = node.optional ? ', true' : '';
      if (node.computed && (node.optional || shortCircuits(node.object))) {
        // The key is evaluated only once the object did not short-circuit.
        open(node, node.object, `(${api}.v = (`);
        edits.replace(
          node.object.end,
          node.property.start,
          `), ${api}.sv(${api}.v${optional}) ? ${api}.S : ${api}.idx(${api}.v, (`
        );
        close(node, node.property, ')))');
        return;
      }
      open(node, node.object, `${api}.idx((`);
      if (node.computed) {
        edits.replace(node.object.end, node.property.start, '), (');
        close(node, node.property, `)${optional})`);
      } else {
        edits.replace(
          node.object.end,
          node.end,
          `), ${memberKey(node)}${optional})`,
          { kind: SourceEditKind.End, span: spanOf(node) }
        );
      }
    },
    TryStatement(node, _state, ancestors) {
      // What the body throws passes `caught` on its way to the handler,
      // which receives it as `caught` hands it on, or to a finalizer, which
      // may swallow it unseen.
      // A handler whose parameter `misbinds` is marked on the way to it,
      // before the binding runs its defaults.
      const thrown = `${api}_e`;
      const inner = spanOf(node.block) - 1;
      const handed = `${api}.caught(${thrown}${node.handler?.param ? '' : ', false'})`;
      edits.insert(node.block.start + 1, 'try {', inner);
      edits.insert(
        node.block.end - 1,
        `} catch (${thrown}) { ${api}.st.thrown ??= ${thrown}; throw ${misbinds(node.handler?.param) ? `${api}.mt(${handed})` : handed}; }`,
        inner,
        SourceEditKind.End
      );
      if (!node.handler) return;
      // A throw may have cut the body short, its callees' writes included,
      // and the handler may have run.
      const merges = [mergeFor([node.block, node.handler], node)];
      if (hasLoopExit(node.handler.body)) {
        const target = exitTarget(ancestors, undefined, true);
        if (target) merges.push(hoistedMerge(target.node, target.ancestors));
      }
      const body = merges
        .filter((merge) => merge !== '')
        .map((merge) => `(${merge})();`)
        .join(' ');
      if (body === '') return;
      const token = `${api}_T${node.start}`;
      // A block, so a label on the statement stays on it rather than on the declaration.
      const statement = wrappableStatement(node, ancestors);
      const span = spanOf(statement) + 2;
      edits.insert(statement.start, `{ let ${token} = ${api}.n0; `, span);
      const merge = `if (${api}.n0 !== ${token}) { ${body} }`;
      // A return leaves past the merge after the statement, once the body,
      // the return's own operand included, may have thrown instead; a
      // finalizer merges on the way out.
      if (!node.finalizer) {
        const exit = `${token}, () => { ${body} }`;
        for (const ret of tryExits.get(node) ?? []) {
          if (ret.argument)
            edits.wrap(ret.argument, `${api}.te((`, `), ${exit})`);
          else
            edits.insert(
              ret.start + 'return'.length,
              ` ${api}.te(undefined, ${exit}),`,
              1
            );
        }
      }
      // A finalizer runs after the handler, so what the handler may have
      // written is unknown to it too.
      if (node.finalizer) {
        edits.insert(node.finalizer.start + 1, merge, spanOf(node.finalizer));
      } else {
        edits.insert(
          node.end,
          ` ${merge}`,
          spanOf(node) + 1,
          SourceEditKind.End
        );
      }
      edits.insert(statement.end, ' }', span, SourceEditKind.End);
    },
  });

  // A rejection handler never runs in the dry run; the real run's may, once
  // the promise it is on settles. What it would write is tainted then.
  simple(ast, {
    CallExpression(node) {
      const { callee } = node;
      if (callee.type !== 'MemberExpression' || callee.computed) return;
      const method = propertyName(callee);
      const handler =
        method === 'catch'
          ? node.arguments[0]
          : method === 'then'
            ? node.arguments[1]
            : undefined;
      if (!handler) return;
      let merge = '';
      if (isFunction(handler)) {
        merge = mergeFor([handler], node);
      } else if (
        handler.type === 'Identifier' ||
        rootIdentifier(handler) !== 'console'
      ) {
        // A handler the program did not write here may write anything in scope.
        const scanned = emptyWrites();
        const resolved =
          handler.type === 'Identifier'
            ? staticCallee(scopes.resolve(handler.name, node))
            : undefined;
        if (resolved) addTo(scanned.calls, resolved, []);
        else scanned.opaque = true;
        merge = mergeFor([], node, scanned);
      }
      if (merge === '') return;
      edits.wrap(node, `${api}.rc((`, `), ${merge})`);
    },
  });
}
