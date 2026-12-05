import { ScriptRuntimeErrorClass } from '@/repl/protocol/enums';

// The guest reports an escaping value as `String(value)`, so a native error
// reads `<constructor>: <V8 message template>`. A program that throws the same
// text itself is misread, which is rare enough not to matter for telemetry.
const RUNTIME_ERROR_CLASSES: readonly (readonly [
  RegExp,
  ScriptRuntimeErrorClass,
])[] = [
  // bootstrap.js `toolsView()`, and the dry run's recorder word for word
  [
    /^TypeError: Unknown Script tool binding\./,
    ScriptRuntimeErrorClass.UnknownBinding,
  ],
  // V8 reads `f(...) is not a function or its return value is not iterable`
  // (or `not async iterable`) for both a missing callee and a non-iterable
  // result, so the compound form cannot say which and must precede both.
  [
    /^TypeError: [\s\S]* is not a function or its return value is not (?:async )?iterable/,
    ScriptRuntimeErrorClass.Other,
  ],
  [
    /^TypeError: [\s\S]* is not a function/,
    ScriptRuntimeErrorClass.NotAFunction,
  ],
  [
    /^TypeError: (?:[\s\S]* is not (?:async )?iterable|Spread syntax requires \.\.\.iterable\[Symbol\.iterator\] to be a function)/,
    ScriptRuntimeErrorClass.NotIterable,
  ],
  [
    /^TypeError: (?:Cannot (?:read|set) properties of |Cannot destructure |Cannot convert undefined or null to object|Cannot use 'in' operator to search for [^\n]* in (?:undefined|null)(?=\n|$))/,
    ScriptRuntimeErrorClass.ReadOfNullish,
  ],
  [/^ReferenceError: \S+ is not defined/, ScriptRuntimeErrorClass.NotDefined],
  [
    /^SyntaxError: [\s\S]*(?:is not valid JSON|JSON input|JSON at position)/,
    ScriptRuntimeErrorClass.JsonParse,
  ],
  // `String(new RangeError())` is the bare name: no colon follows it.
  [/^RangeError(?:: |\n|$)/, ScriptRuntimeErrorClass.Range],
  [
    /^(?:Type|Reference|Syntax|URI|Eval|Aggregate)Error(?:: |\n|$)/,
    ScriptRuntimeErrorClass.Other,
  ],
];

/** What kind of error a program let escape, read from its guest-side message. */
export function classifyRuntimeError(message: string): ScriptRuntimeErrorClass {
  return (
    RUNTIME_ERROR_CLASSES.find(([pattern]) => pattern.test(message))?.[1] ??
    ScriptRuntimeErrorClass.UserThrow
  );
}
