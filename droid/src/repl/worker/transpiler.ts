import { parse } from 'acorn';
import { ancestor } from 'acorn-walk';

import { ScriptFailureCategory } from '@factory/common/session';
import { MetaError } from '@factory/logging/errors';

import type { ReplToolBinding } from '@/repl/protocol/types';
import { bareArgument, bareFieldsByPath } from '@/repl/scriptPermissions';
import { ScriptRunError } from '@/repl/worker/errors';

const MAX_SCRIPT_DIAGNOSTICS = 5;

/** The statement of transpiled `code` at a guest-reported 1-based `line`. */
export function scriptStatementAt(
  code: string,
  line: number
): string | undefined {
  return code.split(/\r\n|[\n\r\u2028\u2029]/)[line - 1]?.trim() || undefined;
}

const INPUTS_HINT =
  'Put literal text (file bodies, patches, replacement text) in an input block and read it as `inputs.<name>`.';

function formatBuildMessage(error: object): string {
  const message = String(Reflect.get(error, 'message'));
  const position: unknown = Reflect.get(error, 'position');
  if (typeof position !== 'object' || position === null) return message;
  const line = Reflect.get(position, 'line');
  const column = Reflect.get(position, 'column');
  const lineText = Reflect.get(position, 'lineText');
  const location =
    typeof line === 'number' && typeof column === 'number'
      ? ` at program line ${line}, column ${column}`
      : '';
  const excerpt =
    typeof lineText === 'string' && lineText.length > 0
      ? `\n  ${lineText.trim()}`
      : '';
  return [message, location, excerpt].join('');
}

function collectBuildMessages(error: unknown): object[] {
  if (typeof error !== 'object' || error === null) return [];
  if (Reflect.get(error, 'name') === 'BuildMessage') return [error];
  if (Reflect.get(error, 'name') !== 'AggregateError') return [];
  const nested: unknown = Reflect.get(error, 'errors');
  return Array.isArray(nested) ? nested.flatMap(collectBuildMessages) : [];
}

/** Prepares JavaScript REPL source without evaluating it or loading modules. */
export class ScriptTranspiler {
  private readonly transpiler = new Bun.Transpiler({
    loader: 'js',
    target: 'bun',
    replMode: true,
    // Bun otherwise injects import.meta.require and folds typeof require. The
    // guest defines this name to fail with the constraint spelled out.
    define: { require: '__script_require' },
  });

  /**
   * Preserve top-level await and the trailing expression for the V8 worker,
   * which awaits a trailing promise and then discards the value. A program
   * that uses a top-level `return` is compiled as a function body, so Bun
   * envelopes the returned value as it does a trailing expression. Only a program that awaits needs an async body.
   * A bare argument to a tool declared to take one (`tools.ApplyPatch(patch)`)
   * is wrapped into the tool's field, which is all the guest forwards.
   * Every edit keeps source on its original lines for parser diagnostics.
   */
  transpile(code: string, bindings: readonly ReplToolBinding[] = []): string {
    let program;
    try {
      program = parse(code, {
        ecmaVersion: 'latest',
        sourceType: 'script',
        allowReturnOutsideFunction: true,
        allowAwaitOutsideFunction: true,
      });
    } catch {
      // GLM sometimes writes its tool-call argument markup where `key: "`
      // belongs, as in `summary</arg_key><arg_value>Check logs",`.
      const repaired = code.replace(
        /(\w+)(?:<\/arg_key>(?:<arg_value>)?|:<arg_value>) */g,
        (match: string, key: string, offset: number) =>
          // Quoted, template, and numeric values kept their delimiter.
          /^["'`\d]/.test(code.slice(offset + match.length))
            ? `${key}: `
            : `${key}: "`
      );
      if (repaired !== code) {
        try {
          return this.transpile(repaired, bindings);
        } catch {
          // Report diagnostics against the source the model wrote.
        }
      }
      // Bun owns source diagnostics, including multiple errors and excerpts.
      return this.transform(code);
    }
    let returns = false;
    let awaits = false;
    const insertions: Array<{ at: number; text: string }> = [];
    const bareFields = bareFieldsByPath(bindings);
    const inFunction = (parents: readonly { type: string }[]) =>
      parents.some((parent) =>
        [
          'FunctionDeclaration',
          'FunctionExpression',
          'ArrowFunctionExpression',
        ].includes(parent.type)
      );
    ancestor(program, {
      ReturnStatement(_node, _state, parents) {
        if (!inFunction(parents)) returns = true;
      },
      AwaitExpression(_node, _state, parents) {
        if (!inFunction(parents)) awaits = true;
      },
      ForOfStatement(node, _state, parents) {
        if (node.await && !inFunction(parents)) awaits = true;
      },
      ...(bareFields.size > 0
        ? {
            CallExpression(node) {
              const bare = bareArgument(node, bareFields);
              if (!bare) return;
              insertions.push(
                { at: bare.start, text: `{ ${bare.field}: ` },
                { at: bare.end, text: ' }' }
              );
            },
          }
        : {}),
    });
    const last = program.body.at(-1);
    // A skipped guard return leaves the trailing expression as the REPL result,
    // whether the surrounding function body is synchronous or asynchronous.
    if (returns && last?.type === 'ExpressionStatement') {
      insertions.push({ at: last.start, text: 'return ' });
    }
    insertions.sort((a, b) => a.at - b.at);
    const pieces: string[] = [];
    let cursor = 0;
    for (const { at, text } of insertions) {
      pieces.push(code.slice(cursor, at), text);
      cursor = at;
    }
    pieces.push(code.slice(cursor));
    return this.transform(
      returns
        ? `(${awaits ? 'async ' : ''}() => {${pieces.join('')}\n})()`
        : pieces.join('')
    );
  }

  private transform(code: string): string {
    try {
      return this.transpiler.transformSync(code);
    } catch (error) {
      const diagnostics = collectBuildMessages(error).slice(
        0,
        MAX_SCRIPT_DIAGNOSTICS
      );
      if (diagnostics.length > 0) {
        throw new ScriptRunError(
          [...diagnostics.map(formatBuildMessage), INPUTS_HINT].join('\n\n'),
          ScriptFailureCategory.ProgramSyntax,
          { cause: error }
        );
      }
      if (error instanceof Error) throw error;
      throw new MetaError('Script transpilation failed');
    }
  }
}
