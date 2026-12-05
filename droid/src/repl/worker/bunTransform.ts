import { SCRIPT_TRANSFORM_OPTIONS } from '@/repl/constants';

// Built on first use: hosts that import the transpiler under Node, as tests
// do, load this module without a Bun runtime.
let transpiler: Bun.Transpiler | undefined;

/**
 * Bun's REPL transform of `code`. Throws what Bun throws for a program it
 * refuses: a BuildMessage, or an AggregateError of them.
 */
export function transformScript(code: string): string {
  transpiler ??= new Bun.Transpiler(SCRIPT_TRANSFORM_OPTIONS);
  return transpiler.transformSync(code);
}
