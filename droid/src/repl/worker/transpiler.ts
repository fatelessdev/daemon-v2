import {
  parse,
  tokenizer,
  type AnyNode,
  type CallExpression,
  type Comment,
  type Node,
} from 'acorn';
import { ancestor, simple } from 'acorn-walk';

import { ScriptFailureCategory } from '@factory/common/session';
import { TOOL_LLM_ID_TASK } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError } from '@factory/logging/errors';

import {
  LINE_TERMINATOR,
  SCRIPT_PARSE_OPTIONS,
  TOOLS_PARAMETER,
} from '@/repl/constants';
import { scriptBareArgumentField } from '@/repl/nestedToolDeclarations';
import type { ReplToolBinding, TranspiledScript } from '@/repl/protocol/types';
import type {
  DryRunOptions,
  DryRunSource,
  ParsedScript,
  ScriptShape,
} from '@/repl/types';
import { transformScript } from '@/repl/worker/bunTransform';
import {
  dryRunEnvelope,
  dryRunNames,
  freshName,
  reservedNameText,
} from '@/repl/worker/dryRun';
import {
  dryRunEdits,
  functionDepth,
  installsRenderableCode,
  visitPattern,
} from '@/repl/worker/dryRunEdits';
import { SourceEditKind } from '@/repl/worker/enums';
import { ScriptRunError } from '@/repl/worker/errors';
import { scriptSteps } from '@/repl/worker/scriptSteps';
import { SourceEdits } from '@/repl/worker/sourceEdits';

const MAX_SCRIPT_DIAGNOSTICS = 5;

const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/g;

/** The lines of JavaScript `code` as the guest numbers them, found once. */
export function scriptLines(code: string) {
  const starts = [0];
  const ends: number[] = [];
  for (const lineBreak of code.matchAll(LINE_BREAK)) {
    ends.push(lineBreak.index);
    starts.push(lineBreak.index + lineBreak[0].length);
  }
  ends.push(code.length);
  return {
    /** The 1-based line and 0-based column of `offset`. */
    position(offset: number): { line: number; column: number } {
      let low = 0;
      let high = starts.length - 1;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (starts[middle]! <= offset) low = middle;
        else high = middle - 1;
      }
      return { line: low + 1, column: offset - starts[low]! };
    },
    /** The statement on a 1-based `line`. */
    statementAt(line: number): string | undefined {
      const start = starts[line - 1];
      if (start === undefined) return undefined;
      return code.slice(start, ends[line - 1]).trim() || undefined;
    },
  };
}

const INPUTS_HINT =
  'Put literal text (file bodies, patches, replacement text) in an input block and read it as `inputs.<name>`.';
const NO_MODULES =
  'import and export are not available inside a Script: there are no modules. Use tools.<path> and the Script globals.';
const PROGRAM_BINDINGS_DECLARED =
  "`tools` and `inputs` are the host's bindings; rename the declaration";
/**
 * The refusal for a global declaration of each name the host binds: the
 * real-run block's lexical captures, which the global would collide with,
 * and the guest's read-only `require`, which would ignore the write.
 */
const HOST_BINDING_DECLARED: ReadonlyMap<string, string> = new Map([
  [TOOLS_PARAMETER, PROGRAM_BINDINGS_DECLARED],
  ['inputs', PROGRAM_BINDINGS_DECLARED],
  ...['__script_tools', 'require'].map(
    (name) =>
      [
        name,
        `\`${name}\` is the host's binding; rename the declaration`,
      ] as const
  ),
]);

/**
 * `value` as a JavaScript literal on the envelope's first line, which every
 * guest line number counts from, so a key the program spelled with a line
 * separator stays escaped.
 */
const envelopeLiteral = (value: unknown) =>
  JSON.stringify(value).replace(
    /[\u2028\u2029]/g,
    (separator) => `\\u${separator.charCodeAt(0).toString(16)}`
  );

/**
 * The helper every tool call's root is read through, named so the program
 * cannot. It holds the run's root and sited views, and the builtins it
 * throws with, as they were before the program ran, since the program may
 * assign any of them: a call through whatever it assigned to `tools` calls
 * what it assigned.
 *
 * V8 names a callee that is not a function by the expression that reads it,
 * which for a sited call is the helper's call (`__site(...).mcp`). So a call
 * whose static `tools.<path>` names no bound tool first reads that path
 * through its view. When the path reaches something other than a function,
 * the call reads it off a stand-in instead, whose path ends at a function
 * that throws V8's TypeError under the path the program wrote, from the
 * call's own frame, after its arguments, as V8's own would. A read that
 * throws throws again where the program makes it.
 */
const SITE_HELPER = '__site';
const siteHelperDeclaration = (
  helper: string,
  unboundCalls: ScriptShape['unboundCalls']
) => {
  const calls = [...unboundCalls].map(
    ([site, path]) =>
      `${site}: ${envelopeLiteral([`${TOOLS_PARAMETER}.${path.join('.')}`, path])}`
  );
  return [
    `const ${helper} = ((root, sited, calls, Failure, capture) => (n, v) => {`,
    'if (v !== root) return v;',
    'const view = sited(n);',
    'const call = calls[n];',
    'if (call === undefined) return view;',
    'const path = call[1];',
    'let target = view;',
    'try { for (let i = 0; i < path.length; i++) target = target[path[i]]; } catch { return view; }',
    "if (typeof target === 'function') return view;",
    "const fail = () => { const error = new Failure(call[0] + ' is not a function'); capture(error, fail); throw error; };",
    'let standIn = fail;',
    'for (let i = path.length - 1; i >= 0; i--) standIn = { [path[i]]: standIn };',
    'return standIn;',
    `})(${TOOLS_PARAMETER}, __script_tools, {${['__proto__: null', ...calls].join(', ')}}, TypeError, Error.captureStackTrace); `,
  ].join(' ');
};

/**
 * Lightweight, newline-free ES polyfills for standard Web globals (`atob`,
 * `btoa`, `TextEncoder`, `TextDecoder`, `URLSearchParams`) missing in the
 * minimal native `script-runtime` worker. Single-line so program line offsets
 * (`statementAt`) stay exact.
 */
export const WEB_GLOBALS_POLYFILL = [
  '(() => {',
  "const _B='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';",
  "if (typeof globalThis.btoa==='undefined') globalThis.btoa=(s)=>{const str=String(s);let out='';for(let i=0;i<str.length;i+=3){const a=str.charCodeAt(i),b=i+1<str.length?str.charCodeAt(i+1):NaN,c=i+2<str.length?str.charCodeAt(i+2):NaN;if(a>255||b>255||c>255)throw new Error('btoa: character out of Latin1 range');const n=(a<<16)|((b||0)<<8)|(c||0);out+=_B[(n>>18)&63]+_B[(n>>12)&63]+(Number.isNaN(b)?'=':_B[(n>>6)&63])+(Number.isNaN(c)?'=':_B[n&63]);}return out;};",
  "if (typeof globalThis.atob==='undefined') globalThis.atob=(s)=>{const clean=String(s).replace(/[\\t\\n\\f\\r ]+/g,'');if(clean.length%4===1)throw new Error('atob: invalid base64 length');const pad=clean.length%4===0?clean:clean+'='.repeat(4-(clean.length%4));let out='';for(let i=0;i<pad.length;i+=4){const a=_B.indexOf(pad[i]),b=_B.indexOf(pad[i+1]),c=pad[i+2]==='='?0:_B.indexOf(pad[i+2]),d=pad[i+3]==='='?0:_B.indexOf(pad[i+3]);if(a<0||b<0||c<0||d<0)throw new Error('atob: invalid base64 character');const n=(a<<18)|(b<<12)|(c<<6)|d;out+=String.fromCharCode((n>>16)&255);if(pad[i+2]!=='=')out+=String.fromCharCode((n>>8)&255);if(pad[i+3]!=='=')out+=String.fromCharCode(n&255);}return out;};",
  "if (typeof globalThis.TextEncoder==='undefined') globalThis.TextEncoder=class TextEncoder{constructor(){this.encoding='utf-8';}encode(input=''){const s=String(input);const bytes=[];for(let i=0;i<s.length;i++){let cp=s.charCodeAt(i);if(cp>=0xd800&&cp<=0xdbff&&i+1<s.length){const lo=s.charCodeAt(i+1);if(lo>=0xdc00&&lo<=0xdfff){cp=((cp-0xd800)<<10)+(lo-0xdc00)+0x10000;i++;}}if(cp<0x80)bytes.push(cp);else if(cp<0x800)bytes.push(0xc0|(cp>>6),0x80|(cp&0x3f));else if(cp<0x10000)bytes.push(0xe0|(cp>>12),0x80|((cp>>6)&0x3f),0x80|(cp&0x3f));else bytes.push(0xf0|(cp>>18),0x80|((cp>>12)&0x3f),0x80|((cp>>6)&0x3f),0x80|(cp&0x3f));}return new Uint8Array(bytes);}};",
  "if (typeof globalThis.TextDecoder==='undefined') globalThis.TextDecoder=class TextDecoder{constructor(label='utf-8'){this.encoding=String(label||'utf-8').toLowerCase();}decode(input){if(!input)return '';const u8=input instanceof Uint8Array?input:ArrayBuffer.isView(input)?new Uint8Array(input.buffer,input.byteOffset,input.byteLength):new Uint8Array(input);let out='';for(let i=0;i<u8.length;){const b0=u8[i++];if(b0<0x80){out+=String.fromCharCode(b0);}else if((b0&0xe0)===0xc0&&i<u8.length){out+=String.fromCharCode(((b0&0x1f)<<6)|(u8[i++]&0x3f));}else if((b0&0xf0)===0xe0&&i+1<u8.length){out+=String.fromCharCode(((b0&0x0f)<<12)|((u8[i++]&0x3f)<<6)|(u8[i++]&0x3f));}else if((b0&0xf8)===0xf0&&i+2<u8.length){const cp=(((b0&0x07)<<18)|((u8[i++]&0x3f)<<12)|((u8[i++]&0x3f)<<6)|(u8[i++]&0x3f))-0x10000;out+=String.fromCharCode(0xd800+(cp>>10),0xdc00+(cp&0x3ff));}else{out+='\\ufffd';}}return out;}};",
  "if (typeof globalThis.URLSearchParams==='undefined') globalThis.URLSearchParams=class URLSearchParams{constructor(init){this._p=[];if(init===undefined||init===null)return;if(typeof init==='string'){const q=init.startsWith('?')?init.slice(1):init;if(!q)return;for(const part of q.split('&')){if(!part)continue;const eq=part.indexOf('=');const k=eq>=0?part.slice(0,eq):part;const v=eq>=0?part.slice(eq+1):'';this._p.push([decodeURIComponent(k.replace(/\\+/g,' ')),decodeURIComponent(v.replace(/\\+/g,' '))]);}}else if(init instanceof globalThis.URLSearchParams){for(const [k,v] of init._p)this._p.push([k,v]);}else if(Array.isArray(init)||typeof init[Symbol.iterator]==='function'){for(const pair of init){if(!pair||pair.length!==2)throw new TypeError('URLSearchParams pair must have length 2');this._p.push([String(pair[0]),String(pair[1])]);}}else if(typeof init==='object'){for(const k of Object.keys(init))this._p.push([String(k),String(init[k])]);}}get size(){return this._p.length;}append(k,v){this._p.push([String(k),String(v)]);}delete(k,v){const ks=String(k);const hasV=v!==undefined;const vs=hasV?String(v):'';this._p=this._p.filter(([ek,ev])=>ek!==ks||(hasV&&ev!==vs));}get(k){const ks=String(k);const f=this._p.find(([ek])=>ek===ks);return f?f[1]:null;}getAll(k){const ks=String(k);return this._p.filter(([ek])=>ek===ks).map(([,ev])=>ev);}has(k,v){const ks=String(k);const hasV=v!==undefined;const vs=hasV?String(v):'';return this._p.some(([ek,ev])=>ek===ks&&(!hasV||ev===vs));}set(k,v){const ks=String(k),vs=String(v);let set=false;const next=[];for(const [ek,ev] of this._p){if(ek===ks){if(!set){next.push([ks,vs]);set=true;}}else next.push([ek,ev]);}if(!set)next.push([ks,vs]);this._p=next;}sort(){this._p.sort((a,b)=>(a[0]<b[0]?-1:a[0]>b[0]?1:0));}keys(){return this._p.map(([k])=>k)[Symbol.iterator]();}values(){return this._p.map(([,v])=>v)[Symbol.iterator]();}entries(){return this._p.map(([k,v])=>[k,v])[Symbol.iterator]();}[Symbol.iterator](){return this.entries();}forEach(cb,thisArg){for(const [k,v] of this._p)cb.call(thisArg,v,k,this);}toString(){const enc=(s)=>encodeURIComponent(s).replace(/%20/g,'+').replace(/[!'()*]/g,(c)=>'%'+c.charCodeAt(0).toString(16).toUpperCase());return this._p.map(([k,v])=>`${enc(k)}=${enc(v)}`).join('&');}};",
  '})(); ',
].join('');

/**
 * The worker runs the program as a script. Its first statements take the
 * run's bindings, which bootstrap.js leaves in a global, as lexical
 * bindings of the block that holds the program, and delete that global, so
 * program code reaches them only by name.
 */
const BINDINGS_CAPTURE = `let ${TOOLS_PARAMETER} = __script_bindings.tools; const inputs = __script_bindings.inputs; const __script_tools = __script_bindings.scriptTools; delete globalThis.__script_bindings; ${WEB_GLOBALS_POLYFILL}`;

/** Whether a `var` at the end of `ancestors` declares its names in the program's scope. */
function declaresInProgram(ancestors: readonly Node[]): boolean {
  return (
    functionDepth(ancestors) === 0 &&
    !ancestors.some((node) => node.type === 'StaticBlock')
  );
}

// GLM sometimes writes its tool-call argument markup where `key: "` belongs,
// as in `summary</arg_key><arg_value>Check logs",`.
function repairArgumentMarkup(code: string): string {
  return code.replace(
    /(\w+)(?:<\/arg_key>(?:<arg_value>)?|:<arg_value>) */g,
    (match: string, key: string, offset: number) =>
      // Quoted, template, and numeric values kept their delimiter.
      /^["'`\d]/.test(code.slice(offset + match.length))
        ? `${key}: `
        : `${key}: "`
  );
}

/**
 * What `parseProgram` makes of a complete program as Bun's transform reads
 * it: the text as written, or its markup repair when only the repair parses.
 * Throws acorn's SyntaxError for a program neither reading parses.
 */
function parseReading<T>(
  code: string,
  parseProgram: (program: string) => T
): T {
  try {
    return parseProgram(code);
  } catch (error) {
    const repaired = repairArgumentMarkup(code);
    if (repaired !== code) {
      try {
        return parseProgram(repaired);
      } catch {
        // Report diagnostics against the source the model wrote.
      }
    }
    throw error;
  }
}

/** Parse a complete program as Bun's transform reads it (see parseReading). */
export function parseScriptProgram(code: string): ParsedScript {
  return parseReading(code, (program) => ({
    program,
    ast: parse(program, SCRIPT_PARSE_OPTIONS),
  }));
}

/** `program` parsed, and its comments in source order. */
function parseWithComments(program: string): [ParsedScript, Comment[]] {
  const comments: Comment[] = [];
  const ast = parse(program, {
    ...SCRIPT_PARSE_OPTIONS,
    onComment: comments,
  });
  return [{ program, ast }, comments];
}

/**
 * A diagnostic about the program as the model wrote it, at its 1-based
 * `line` and `column`, with the line's text as an excerpt.
 */
export function formatProgramDiagnostic(
  message: string,
  {
    line,
    column,
    lineText,
  }: { line: number; column: number; lineText?: string }
): string {
  const excerpt = lineText ? `\n  ${lineText.trim()}` : '';
  return `${message} at program line ${line}, column ${column}${excerpt}`;
}

function formatBuildMessage(error: object, lineOffset: number): string {
  const message = String(Reflect.get(error, 'message'));
  const position: unknown = Reflect.get(error, 'position');
  if (typeof position !== 'object' || position === null) return message;
  const line: unknown = Reflect.get(position, 'line');
  const column: unknown = Reflect.get(position, 'column');
  const lineText: unknown = Reflect.get(position, 'lineText');
  if (typeof line !== 'number' || typeof column !== 'number') return message;
  return formatProgramDiagnostic(message, {
    line: line - lineOffset,
    column,
    lineText: typeof lineText === 'string' ? lineText : undefined,
  });
}

function collectBuildMessages(error: unknown): object[] {
  if (typeof error !== 'object' || error === null) return [];
  if (Reflect.get(error, 'name') === 'BuildMessage') return [error];
  if (Reflect.get(error, 'name') !== 'AggregateError') return [];
  const nested: unknown = Reflect.get(error, 'errors');
  return Array.isArray(nested) ? nested.flatMap(collectBuildMessages) : [];
}

function syntaxError(diagnostics: string[], cause: unknown): ScriptRunError {
  return new ScriptRunError(
    [...diagnostics, INPUTS_HINT].join('\n\n'),
    ScriptFailureCategory.ProgramSyntax,
    { cause }
  );
}

/**
 * The property name `key` reads before the program runs: a name, or a
 * computed string, number (negated or not), or template without
 * substitutions, as the runtime converts each to a property key.
 */
function staticKey(key: AnyNode, computed: boolean): string | undefined {
  if (!computed) return key.type === 'Identifier' ? key.name : undefined;
  let sign = 1;
  let operand = key;
  while (operand.type === 'UnaryExpression' && operand.operator === '-') {
    sign = -sign;
    operand = operand.argument;
  }
  if (operand.type === 'Literal' && typeof operand.value === 'number') {
    return String(sign * operand.value);
  }
  if (operand !== key) return undefined;
  if (operand.type === 'Literal' && typeof operand.value === 'string') {
    return operand.value;
  }
  return operand.type === 'TemplateLiteral' && operand.expressions.length === 0
    ? (operand.quasis[0]!.value.cooked ?? undefined)
    : undefined;
}

/** Whether a call, or a member read in its callee, is optional. */
function hasOptionalLink(call: CallExpression): boolean {
  if (call.optional) return true;
  for (
    let current: AnyNode = call.callee;
    current.type === 'MemberExpression';
    current = current.object
  )
    if (current.optional) return true;
  return false;
}

/** The static `tools.<path>` of a callee, when it names one. */
function staticToolsPath(callee: AnyNode): string[] | undefined {
  const path: string[] = [];
  let current: AnyNode = callee;
  while (current.type === 'MemberExpression') {
    const segment = staticKey(current.property, current.computed);
    if (segment === undefined) return undefined;
    path.unshift(segment);
    current = current.object;
  }
  return current.type === 'Identifier' &&
    current.name === TOOLS_PARAMETER &&
    path.length > 0
    ? path
    : undefined;
}

/**
 * The call whose callee's root `ancestors` ends at: `tools.a.b(...)` for the
 * `tools` in it. Only such a read becomes a sited view, so every value of
 * `tools` the program keeps, compares, or passes is the one root.
 */
function rootedCall(ancestors: readonly Node[]): CallExpression | undefined {
  const node = ancestors.at(-1)!;
  let child = node as AnyNode;
  for (let index = ancestors.length - 2; index >= 0; index--) {
    const parent = ancestors[index]! as AnyNode;
    if (parent.type === 'MemberExpression' && parent.object === child) {
      child = parent;
      continue;
    }
    return child !== node &&
      parent.type === 'CallExpression' &&
      parent.callee === child
      ? parent
      : undefined;
  }
  return undefined;
}

/**
 * The program as Bun's REPL transform reads it, its meaning unchanged. The
 * root of every tool call is read through the site helper with its offset
 * in the program, which Bun prints as written, and a bare argument to a
 * tool declared to take one (`tools.ApplyPatch(patch)`) is wrapped into the
 * tool's field, which is all the guest forwards. A program that returns is
 * the body of an arrow (async when it awaits), as on dev, so its
 * declarations are the arrow's own and its trailing expression is returned.
 * Bun envelopes the arrow's call as it does any trailing expression, so the
 * guest awaits what the program returns.
 */
function shapeScript(
  { program, ast }: ParsedScript,
  bindings: readonly ReplToolBinding[],
  helper: string
): ScriptShape {
  const edits = new SourceEdits();
  const sites: number[] = [];
  const unboundCalls = new Map<number, string[]>();
  const boundPaths = new Set<string>();
  const bareFieldByPath = new Map<string, string>();
  for (const binding of bindings) {
    const key = JSON.stringify(binding.path);
    boundPaths.add(key);
    const field = scriptBareArgumentField(binding.toolName);
    if (field !== undefined) bareFieldByPath.set(key, field);
  }
  let awaits = false;
  let wrapped = false;
  ancestor(ast, {
    Identifier(node, _state, ancestors) {
      if (node.name !== TOOLS_PARAMETER) return;
      const call = rootedCall(ancestors);
      if (!call) return;
      sites.push(node.start);
      const path = staticToolsPath(call.callee);
      // An optional link must still see a missing member as nullish: a
      // stand-in would make `tools.X.y?.(f())` run `f()` and throw.
      if (
        path &&
        !hasOptionalLink(call) &&
        !boundPaths.has(JSON.stringify(path))
      )
        unboundCalls.set(node.start, path);
      edits.replace(
        node.start,
        node.end,
        `${helper}(${node.start}, ${TOOLS_PARAMETER})`
      );
    },
    CallExpression(node) {
      const path = staticToolsPath(node.callee);
      const field = path && bareFieldByPath.get(JSON.stringify(path));
      const [argument] = node.arguments;
      if (
        field === undefined ||
        !argument ||
        argument.type === 'SpreadElement' ||
        argument.type === 'ObjectExpression'
      ) {
        return;
      }
      // The envelope encloses every later rewrite of the argument itself, so
      // it orders as the outer edit at the argument's offsets.
      const span = argument.end - argument.start + 1;
      edits.insert(argument.start, `{ ${field}: `, span);
      edits.insert(argument.end, ' }', span, SourceEditKind.End);
    },
    AwaitExpression(_node, _state, ancestors) {
      if (functionDepth(ancestors) === 0) awaits = true;
    },
    ForOfStatement(node, _state, ancestors) {
      if (node.await && functionDepth(ancestors) === 0) awaits = true;
    },
    ReturnStatement(_node, _state, ancestors) {
      if (functionDepth(ancestors) === 0) wrapped = true;
    },
  });
  // Only a script's first characters may be a hashbang, and the wrap's come
  // first; spaces in its place keep every offset.
  const lineEnd = program.search(LINE_TERMINATOR);
  const hashbang = !program.startsWith('#!')
    ? 0
    : lineEnd === -1
      ? program.length
      : lineEnd;
  const source = ' '.repeat(hashbang) + program.slice(hashbang);
  if (!wrapped)
    return {
      text: edits.apply(source),
      plain: source,
      sites,
      unboundCalls,
      wrapped,
    };
  // A guard's return the run skips leaves the trailing expression as the
  // result. The statement's own start, so a parenthesized expression (whose
  // node starts inside its parentheses) is returned whole.
  const last = ast.body.at(-1);
  if (last?.type === 'ExpressionStatement') {
    edits.replace(last.start, last.start, 'return ', {
      kind: SourceEditKind.Start,
      span: last.end - last.start,
    });
  }
  // The wrap opens on a line of its own, so the program's columns stay its own.
  const wrap = (body: string) =>
    `(${awaits ? 'async ' : ''}() => {\n${body}\n})()`;
  return {
    text: wrap(edits.apply(source)),
    plain: wrap(source),
    sites,
    unboundCalls,
    wrapped,
  };
}

/**
 * Refuse a declaration of a host binding that Bun makes a global: one at
 * the top level of a program that does not return, or a `var` outside
 * every function (see HOST_BINDING_DECLARED).
 */
function refuseHostBindingDeclarations({ program, ast }: ParsedScript): void {
  const declared: Array<{ start: number; refusal: string }> = [];
  const collect = (pattern: AnyNode | null | undefined) =>
    visitPattern(pattern, (node) => {
      const refusal =
        node.type === 'Identifier'
          ? HOST_BINDING_DECLARED.get(node.name)
          : undefined;
      if (refusal) declared.push({ start: node.start, refusal });
    });
  for (const statement of ast.body) {
    if (
      statement.type === 'FunctionDeclaration' ||
      statement.type === 'ClassDeclaration'
    )
      collect(statement.id);
  }
  ancestor(ast, {
    VariableDeclaration(node, _state, ancestors) {
      if (node.kind !== 'var' && ancestors.length !== 2) return;
      if (!declaresInProgram(ancestors)) return;
      for (const declarator of node.declarations) collect(declarator.id);
    },
  });
  if (declared.length === 0) return;
  const lines = scriptLines(program);
  throw new ScriptRunError(
    declared
      .sort((a, b) => a.start - b.start)
      .slice(0, MAX_SCRIPT_DIAGNOSTICS)
      .map(({ start, refusal }) => {
        const { line, column } = lines.position(start);
        return formatProgramDiagnostic(refusal, {
          line,
          column: column + 1,
          lineText: lines.statementAt(line),
        });
      })
      .join('\n\n'),
    ScriptFailureCategory.ProgramSyntax
  );
}

/** The arrow body of `(() => { ... })()` (async or not), or undefined for any other node. */
function calledArrowBody(node: AnyNode | undefined) {
  if (node?.type !== 'CallExpression' || node.arguments.length > 0)
    return undefined;
  const { callee } = node;
  return callee.type === 'ArrowFunctionExpression' &&
    callee.body.type === 'BlockStatement'
    ? callee.body
    : undefined;
}

/**
 * Bun's output for a program as the dry run instruments it. Bun prints the
 * program's globals as `var` declarations, then an arrow it calls, whose
 * body is the program's top level; for a wrapped program, that body
 * returns the envelope around the call of the wrap, whose body is. Each
 * site marker in it is read back to the `tools` it marks, so the
 * instrumentation reads the program's own calls.
 */
function dryRunSource(
  output: string,
  helper: string,
  wrapped: boolean
): DryRunSource {
  const { body: statements } = parse(output, SCRIPT_PARSE_OPTIONS);
  // Bun prints nothing for a program with no statements.
  if (statements.length === 0)
    return {
      declarations: '',
      globals: [],
      script: { program: '', ast: parse('', SCRIPT_PARSE_OPTIONS) },
      sites: new Map(),
    };
  const run = statements.at(-1);
  const globals: string[] = [];
  for (const statement of statements.slice(0, -1)) {
    if (statement.type !== 'VariableDeclaration' || statement.kind !== 'var')
      throw new MetaError('Bun printed a Script global unexpectedly');
    for (const { id } of statement.declarations)
      if (id.type === 'Identifier') globals.push(id.name);
  }
  let body =
    run?.type === 'ExpressionStatement'
      ? calledArrowBody(run.expression)
      : undefined;
  if (wrapped) {
    const [only] = body?.body ?? [];
    const envelope =
      only?.type === 'ReturnStatement' &&
      only.argument?.type === 'ObjectExpression'
        ? only.argument.properties.find(
            (property) =>
              property.type === 'Property' &&
              property.key.type === 'Identifier' &&
              property.key.name === 'value'
          )
        : undefined;
    body =
      envelope?.type === 'Property'
        ? calledArrowBody(envelope.value)
        : undefined;
  }
  if (!run || !body)
    throw new MetaError('Bun printed a Script program unexpectedly');
  const markers: Array<{ start: number; end: number; site: number }> = [];
  simple(body, {
    CallExpression(node) {
      const [site, root] = node.arguments;
      if (
        node.callee.type === 'Identifier' &&
        node.callee.name === helper &&
        site?.type === 'Literal' &&
        typeof site.value === 'number' &&
        root?.type === 'Identifier' &&
        root.name === TOOLS_PARAMETER
      )
        markers.push({ start: node.start, end: node.end, site: site.value });
    },
  });
  markers.sort((a, b) => a.start - b.start);
  const pieces: string[] = [];
  const sites = new Map<number, number>();
  let cursor = body.start + 1;
  let length = 0;
  for (const { start, end, site } of markers) {
    const before = output.slice(cursor, start);
    pieces.push(before, TOOLS_PARAMETER);
    length += before.length;
    sites.set(length, site);
    length += TOOLS_PARAMETER.length;
    cursor = end;
  }
  pieces.push(output.slice(cursor, body.end - 1));
  const program = pieces.join('');
  return {
    declarations: output.slice(0, run.start),
    globals,
    script: { program, ast: parse(program, SCRIPT_PARSE_OPTIONS) },
    sites,
  };
}

const TEMPLATE_QUOTE = '`';
const MAX_PREFIX_RETRIES = 8;
/** Tokens after which a `{` opens a block rather than an object literal. */
const BLOCK_BEFORE = new Set([
  ')',
  ';',
  '{',
  '}',
  '=>',
  'name',
  'else',
  'do',
  'try',
  'catch',
  'finally',
]);
const STATEMENT_BOUNDARY = new Set([';', '{', '}']);
type PrefixToken = { label: string; text: string; start: number };
type PrefixOpener = {
  label: string;
  at: number;
  /** Empty for a bracket a cut may not fall inside. */
  closer: string;
  /** Start of the `function` declaration this bracket belongs to. */
  declaration?: number;
  /** The opener below this one; the stack at any cut is shared through these. */
  parent: PrefixOpener | undefined;
};
/** A cut records the top of the stack as of its offset, not a copy of it. */
type PrefixCut = { at: number; top: PrefixOpener | undefined };

/** The stack a cut saw, bottom first. */
function stackOf(top: PrefixOpener | undefined): PrefixOpener[] {
  const stack: PrefixOpener[] = [];
  for (let opener = top; opener; opener = opener.parent) stack.push(opener);
  return stack.reverse();
}

function parsesAsScript(candidate: string): boolean {
  try {
    parse(candidate, SCRIPT_PARSE_OPTIONS);
    return true;
  } catch {
    return false;
  }
}

/** Where the `function` declaration starts when `history` ends just before its parameter list. */
function functionDeclarationStart(
  history: readonly PrefixToken[]
): number | undefined {
  let i = history.length - 1;
  if (history[i]?.label !== 'name') return undefined;
  i--;
  if (history[i]?.label === '*') i--;
  if (history[i]?.label !== 'function') return undefined;
  let start = history[i]!.start;
  i--;
  if (history[i]?.label === 'name' && history[i]?.text === 'async') {
    start = history[i]!.start;
    i--;
  }
  const before = history[i];
  return before === undefined || STATEMENT_BOUNDARY.has(before.label)
    ? start
    : undefined;
}

/**
 * The longest executable prefix of a program still streaming. The raw text
 * is cut at a token boundary where every bracket still open is a block
 * brace, then closed with the braces that stack needs (a `try` gets its
 * `catch`), so a loop or branch whose body is still arriving executes with
 * the body so far. A cut never falls inside a parenthesis, array, object
 * literal, or template: a call is either complete or absent, and no literal
 * is ever finished for the program. A `function` declaration whose body is
 * still arriving is cut away whole, since a call placed before it would run
 * the shortened body. Boundaries are tried from the latest backwards until
 * one parses. Closers are appended, never inserted, so every offset in the
 * result is an offset in the raw text. Undefined when no prefix parses.
 */
export function executablePrefix(text: string): string | undefined {
  const cuts: PrefixCut[] = [];
  const open: PrefixOpener[] = [];
  /** How many openers on the stack a cut may not fall inside. */
  let literals = 0;
  const history: PrefixToken[] = [];
  let lastClosedParen: PrefixOpener | undefined;
  let end = text.length;
  const push = (opener: Omit<PrefixOpener, 'parent'>) => {
    open.push({ ...opener, parent: open.at(-1) });
    if (opener.closer === '') literals++;
  };
  const pop = () => {
    const opener = open.pop();
    if (opener?.closer === '') literals--;
    return opener;
  };
  const cutAfter = (at: number) => {
    if (literals === 0) cuts.push({ at, top: open.at(-1) });
  };
  try {
    for (const token of tokenizer(text, SCRIPT_PARSE_OPTIONS)) {
      const label = token.type.label;
      const prev = history.at(-1);
      if (label === TEMPLATE_QUOTE && open.at(-1)?.label === TEMPLATE_QUOTE) {
        pop();
      } else if (label === '{') {
        const block = prev === undefined || BLOCK_BEFORE.has(prev.label);
        push({
          label,
          at: token.start,
          closer: !block ? '' : prev?.label === 'try' ? '} catch {}' : '}',
          declaration:
            block && prev?.label === ')'
              ? lastClosedParen?.declaration
              : undefined,
        });
        if (block) cutAfter(token.end);
      } else if (
        label === '(' ||
        label === '[' ||
        label === '${' ||
        label === TEMPLATE_QUOTE
      ) {
        push({
          label,
          at: token.start,
          closer: '',
          declaration:
            label === '(' ? functionDeclarationStart(history) : undefined,
        });
      } else if (label === ')' || label === ']' || label === '}') {
        const opener = pop();
        if (label === ')') lastClosedParen = opener;
        cutAfter(token.end);
      } else if (label === ';') {
        cutAfter(token.end);
      }
      history.push({
        label,
        text: text.slice(token.start, token.end),
        start: token.start,
      });
      if (history.length > 8) history.shift();
    }
  } catch (error) {
    // An unterminated token: the text before it is what has arrived whole,
    // and the stack is as of that point.
    const at: unknown = (error as { pos?: unknown }).pos;
    if (typeof at !== 'number') return undefined;
    end = at;
  }
  const quote = open.findIndex((opener) => opener.label === TEMPLATE_QUOTE);
  if (quote !== -1) {
    end = Math.min(end, open[quote]!.at);
    open.length = quote;
  }
  const close = (stack: readonly PrefixOpener[]) =>
    [...stack]
      .reverse()
      .map((opener) => opener.closer)
      .join('');
  const candidates: Array<{ at: number; open: PrefixOpener[] }> = [];
  const seen = new Set<number>();
  const consider = (cut: PrefixCut) => {
    if (cut.at > end) return;
    const stack = stackOf(cut.top);
    if (stack.some((opener) => opener.closer === '')) return;
    const body = stack.findIndex((opener) => opener.declaration !== undefined);
    const settled =
      body === -1
        ? { at: cut.at, open: stack }
        : { at: stack[body]!.declaration!, open: stack.slice(0, body) };
    if (seen.has(settled.at)) return;
    seen.add(settled.at);
    candidates.push(settled);
  };
  consider({ at: end, top: open.at(-1) });
  for (let index = cuts.length - 1; index >= 0; index--) {
    if (candidates.length >= MAX_PREFIX_RETRIES) break;
    consider(cuts[index]!);
  }
  for (const cut of candidates) {
    const candidate = text.slice(0, cut.at) + close(cut.open);
    if (parsesAsScript(candidate)) return candidate;
  }
  return undefined;
}

/**
 * The script the worker evaluates. The statement at a line it reports reads
 * as the model would write it: each site marker on it back to the `tools`
 * it marks.
 */
function transpiledScript(
  code: string,
  sites: TranspiledScript['sites'],
  helper?: string
): TranspiledScript {
  const lines = scriptLines(code);
  const marker =
    helper && new RegExp(`${helper}\\(\\d+, ${TOOLS_PARAMETER}\\)`, 'g');
  return {
    code,
    sites,
    statementAt: (line) => {
      const statement = lines.statementAt(line);
      return marker ? statement?.replace(marker, TOOLS_PARAMETER) : statement;
    },
  };
}

/** Prepares JavaScript REPL source without evaluating it or loading modules. */
export class ScriptTranspiler {
  /**
   * The worker evaluates the result as a script: a block whose first line
   * takes the guest bindings, then Bun's output on lines of its own, so the
   * statement at a line the guest reports is Bun's alone. A read of `tools`
   * at the root of a call's callee goes through the view for its offset in
   * the program, so the worker reports where such a call was made; a call
   * through a value of `tools` the program kept carries no site. A program
   * acorn rejects runs as Bun prints it, with no sites, when Bun reads it
   * (an object literal, `{ a: 1, b: 2 }`).
   */
  transpile(
    code: string,
    bindings: readonly ReplToolBinding[] = []
  ): TranspiledScript {
    let parsed: ParsedScript;
    let comments: Comment[];
    try {
      [parsed, comments] = parseReading(code, parseWithComments);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Bun reads modules, so a static import or export is named for what
      // it is rather than run.
      if (error.message.startsWith("'import' and 'export'"))
        throw syntaxError(
          [
            `${NO_MODULES} ${error.message.slice(error.message.lastIndexOf('('))}`,
          ],
          error
        );
      return transpiledScript(
        `{${BINDINGS_CAPTURE}\n${this.transform(code)}}\n`,
        new Map()
      );
    }
    const helper = freshName(reservedNameText(parsed), SITE_HELPER);
    const { output, sites, unboundCalls } = this.compile(
      parsed,
      bindings,
      helper
    );
    const stepOf = scriptSteps(parsed, comments);
    return transpiledScript(
      `{${BINDINGS_CAPTURE}${siteHelperDeclaration(helper, unboundCalls)}\n${output}}\n`,
      new Map(
        sites.map((site) => {
          const step = stepOf(site);
          return [
            site,
            step === undefined ? { site } : { site, step },
          ] as const;
        })
      ),
      helper
    );
  }

  /**
   * The same program, as Bun prints it, instrumented for the oracle: every
   * `tools` read reaches a recorder instead of a binding, every value a tool
   * result could reach carries taint, and the record travels through the
   * worker's oracle op (see dryRunPrelude.js). Bun reads the text the real
   * run's does, so both runs make the same calls with the same inputs.
   */
  transpileDryRun(
    parsed: ParsedScript,
    bindings: readonly ReplToolBinding[],
    options: DryRunOptions
  ): string {
    const names = dryRunNames(parsed);
    const { output, wrapped, unboundCalls } = this.compile(
      parsed,
      bindings,
      names.site
    );
    const source = dryRunSource(output, names.site, wrapped);
    const edits = new SourceEdits();
    dryRunEdits(source, edits, names);
    return dryRunEnvelope(edits.apply(source.script.program), {
      ...options,
      names,
      prefix: `${source.declarations}{${BINDINGS_CAPTURE}`,
      renderable: installsRenderableCode(source.script.ast),
      toolPaths: bindings.map((binding) => binding.path),
      callees: [...unboundCalls],
      taskPaths: bindings
        .filter((binding) => binding.toolName === TOOL_LLM_ID_TASK)
        .map((binding) => binding.path.join('.')),
    });
  }

  /** Bun's output for `parsed`, shaped with `helper` as its site helper. */
  private compile(
    parsed: ParsedScript,
    bindings: readonly ReplToolBinding[],
    helper: string
  ): Omit<ScriptShape, 'text' | 'plain'> & { output: string } {
    const { text, plain, ...shape } = shapeScript(parsed, bindings, helper);
    if (!shape.wrapped) refuseHostBindingDeclarations(parsed);
    return {
      ...shape,
      output: this.transform(text, plain, shape.wrapped ? 1 : 0),
    };
  }

  /**
   * Bun's output for `code`. When Bun refuses it, its diagnostics are of
   * `plain`, the text without the markers that move the columns after them,
   * `lineOffset` lines below the program's, so each names the model's own
   * line and column.
   */
  private transform(code: string, plain = code, lineOffset = 0): string {
    try {
      return transformScript(code);
    } catch (error) {
      let refused = error;
      if (plain !== code) {
        try {
          transformScript(plain);
        } catch (original) {
          if (collectBuildMessages(original).length > 0) refused = original;
        }
      }
      const diagnostics = collectBuildMessages(refused).slice(
        0,
        MAX_SCRIPT_DIAGNOSTICS
      );
      if (diagnostics.length === 0) throw error;
      throw syntaxError(
        diagnostics.map((message) => formatBuildMessage(message, lineOffset)),
        refused
      );
    }
  }
}
