import { make, type WalkerCallback } from 'acorn-walk';

import { MetaError } from '@factory/logging/errors';
import { isScriptDirective } from '@factory/utils/messages';
import { truncateString } from '@factory/utils/text';

import {
  LINE_TERMINATOR,
  SCRIPT_STEP_TEXT_MAX_CHARS,
  TOOLS_PARAMETER,
} from '@/repl/constants';
import type { ParsedScript } from '@/repl/types';

import type { ScriptStep } from '@factory/droid-sdk-core/protocol/sessionV2';
import type {
  BlockStatement,
  Comment,
  Node,
  Program,
  StaticBlock,
} from 'acorn';

/** The index of the first of `steps`, in source order, at or after `offset`. */
function firstStartingFrom(
  steps: readonly ScriptStep[],
  offset: number
): number {
  let low = 0;
  let high = steps.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (steps[middle]!.offset < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Whether only white space, as JavaScript defines it, precedes `offset` on its line. */
function startsLine(program: string, offset: number): boolean {
  for (let index = offset - 1; index >= 0; index--) {
    const char = program[index]!;
    if (LINE_TERMINATOR.test(char)) return true;
    if (!/\s/.test(char)) return false;
  }
  return true;
}

/**
 * The step of each call site in a program, read from the `comments` its
 * parse reported, in source order. A descriptor is a `//` comment on a line
 * of its own, written before a statement of a statement list (the program, a
 * block, a switch statement's cases, a switch case) rather than inside a
 * statement; a directive-shaped comment (`// @input:`) and an empty one are
 * not descriptors. A switch's cases start where its discriminant ends, a
 * case's statements where its test ends (at `default` when it has none) and
 * a static block's at `static`, so a comment between there and the list's
 * `{` or `:` is a descriptor too. Of the comments before one statement, the
 * first is its descriptor, so a comment wrapped over several lines is headed
 * by its first line. A call belongs to the last descriptor before its own
 * statement in the innermost statement list that has one: a descriptor in a
 * loop body covers the body's later statements, and one above the loop
 * covers the rest of it. A call before any descriptor has no step. A step is
 * its descriptor's offset in the program and text, trimmed and cut to
 * `SCRIPT_STEP_TEXT_MAX_CHARS`.
 */
export function scriptSteps(
  { program, ast }: ParsedScript,
  comments: readonly Comment[]
): (site: number) => ScriptStep | undefined {
  const candidates = comments.flatMap((comment) => {
    const source = program.slice(comment.start, comment.end);
    const text = comment.value.trim();
    // Acorn also reports block comments, a hashbang and HTML-like comments.
    return source.startsWith('//') &&
      text.length > 0 &&
      !isScriptDirective(source) &&
      startsLine(program, comment.start)
      ? [
          {
            offset: comment.start,
            text:
              text.length > SCRIPT_STEP_TEXT_MAX_CHARS
                ? `${truncateString(text, SCRIPT_STEP_TEXT_MAX_CHARS - 1)}\u2026`
                : text,
          },
        ]
      : [];
  });
  if (candidates.length === 0) return () => undefined;
  // A binary search per statement, so the work does not grow with statement
  // lists times descriptors.
  const walkStatements = (
    statements: readonly Node[],
    from: number,
    inherited: ScriptStep | undefined,
    walk: WalkerCallback<ScriptStep | undefined>
  ): void => {
    let step = inherited;
    let gap = from;
    for (const statement of statements) {
      const first = candidates[firstStartingFrom(candidates, gap)];
      if (first !== undefined && first.offset < statement.start) {
        step = first;
      }
      walk(statement, step);
      gap = statement.end;
    }
  };
  const steps = new Map<number, ScriptStep>();
  const body = (
    node: Program | BlockStatement | StaticBlock,
    step: ScriptStep | undefined,
    walk: WalkerCallback<ScriptStep | undefined>
  ): void => walkStatements(node.body, node.start, step, walk);
  // Read by a string, as acorn-walk's own dispatch reads it
  // (`visitor[override || node.type](node, st, c)`). Its typings key each
  // visitor to one node type, so they cannot say that the visitor under a
  // node's type, or under the category a base visitor names for it, takes
  // that node: the call below is untyped, as acorn-walk's is.
  const visitors: Readonly<Record<string, unknown>> = make<
    ScriptStep | undefined
  >({
    Program: body,
    BlockStatement: body,
    StaticBlock: body,
    SwitchStatement: (node, step, walk) => {
      walk(node.discriminant, step);
      walkStatements(node.cases, node.discriminant.end, step, walk);
    },
    SwitchCase: (node, step, walk) => {
      if (node.test) walk(node.test, step);
      walkStatements(node.consequent, node.test?.end ?? node.start, step, walk);
    },
    Identifier: (node, step) => {
      if (step !== undefined && node.name === TOOLS_PARAMETER) {
        steps.set(node.start, step);
      }
    },
  });
  // acorn-walk's visitors, node for node, but handed a callback that queues
  // a node where acorn-walk's own would visit it: a deep expression costs
  // heap, not call stack, so this pass refuses no program the parse took.
  const pending: Array<[Node, ScriptStep | undefined, string?]> = [
    [ast, undefined],
  ];
  const walk: WalkerCallback<ScriptStep | undefined> = (
    node,
    step,
    override?: string
  ) => {
    pending.push([node, step, override]);
  };
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [node, step, override] = next;
    const type = override ?? node.type;
    const visit = visitors[type];
    if (typeof visit !== 'function') {
      throw new MetaError('acorn-walk has no visitor for a Script node', {
        type,
      });
    }
    visit(node, step, walk);
  }
  return (site) => steps.get(site);
}
