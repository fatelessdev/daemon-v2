import { RE2JS } from 're2js';

import { AutomationTriggerType } from '@factory/common/api/v0/automations';
import { MetaError } from '@factory/common/errors';

/** Trigger types a client sees only when it sends the query param beside each. */
const OPT_IN_TRIGGER_TYPES = [
  ['includeWebhookTriggers', AutomationTriggerType.Webhook],
  ['includeAutomationTriggers', AutomationTriggerType.Automation],
  ['includeGithubTriggers', AutomationTriggerType.Github],
] as const;

/**
 * Compat guard for clients that predate a trigger type: older CLIs, daemons
 * and web builds zod-parse automations with a strict trigger-type enum, so a
 * single automation of a type they do not know would break their entire list
 * call. Each such type is returned only to clients that opt in by sending its
 * query param as `true`.
 */
export function filterOptInTriggerTypes<
  T extends { triggerType: AutomationTriggerType },
>(
  automations: T[],
  optIns: Partial<
    Record<(typeof OPT_IN_TRIGGER_TYPES)[number][0], string | null>
  >
): T[] {
  const hidden = new Set<AutomationTriggerType>(
    OPT_IN_TRIGGER_TYPES.filter(([param]) => optIns[param] !== 'true').map(
      ([, triggerType]) => triggerType
    )
  );
  return automations.filter(
    (automation) => !hidden.has(automation.triggerType)
  );
}

const JS_SPACE_CLASS_BODY =
  '\\t\\n\\x{0B}\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}';
const JS_DOT = '[^\\n\\r\\x{2028}\\x{2029}]';
const JS_ANY = '[\\x{0}-\\x{10FFFF}]';
const JS_NOTHING = '[^\\x{0}-\\x{10FFFF}]';
const CLASS_ESCAPES = new Set(['d', 'D', 'w', 'W', 's', 'S']);
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;
const COUNTED_REPEAT = /^\{(\d+)(?:(,)(\d*))?\}/;
const MAX_RE2_REPEAT = 1000;
const LOW_SURROGATE_ESCAPE = /^\\u([dD][c-fC-F][0-9A-Fa-f]{2})/;

function codePointEscape(codePoint: number): string {
  return `\\x{${codePoint.toString(16)}}`;
}

// Fixed text and no cause: the receiver logs this error, and stored filters
// are tenant content that must never reach platform logs.
const PAYLOAD_FILTER_ERROR_SOURCE = 'webhook-payload-filter';

function payloadFilterError(reason: 'invalid' | 'unsupported'): MetaError {
  return new MetaError(
    reason === 'unsupported'
      ? 'Unsupported construct in payload filter'
      : 'Payload filter does not compile',
    { source: PAYLOAD_FILTER_ERROR_SOURCE, reason }
  );
}

/** A refusal from this compiler, as opposed to a fault in it. */
function isPayloadFilterError(error: unknown): boolean {
  return (
    error instanceof MetaError &&
    error.metadata?.source === PAYLOAD_FILTER_ERROR_SOURCE
  );
}

function unsupportedPayloadFilter(): MetaError {
  return payloadFilterError('unsupported');
}

function isQuantifierAt(source: string, i: number): boolean {
  const ch = source.charAt(i);
  return (
    ch === '*' ||
    ch === '+' ||
    ch === '?' ||
    (ch === '{' && COUNTED_REPEAT.test(source.slice(i)))
  );
}

/** Index just past `[` or `[^` when they open the empty class `[]`/`[^]`. */
function emptyClassEnd(source: string, open: number): number | undefined {
  const start = open + (source.charAt(open + 1) === '^' ? 2 : 1);
  return source.charAt(start) === ']' ? start : undefined;
}

function hasNamedGroup(source: string): boolean {
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charAt(i);
    if (ch === '\\') {
      i++;
    } else if (inClass) {
      if (ch === ']') inClass = false;
    } else if (ch === '[') {
      const end = emptyClassEnd(source, i);
      if (end === undefined) inClass = true;
      else i = end;
    } else if (
      source.startsWith('(?<', i) &&
      !['=', '!'].includes(source.charAt(i + 3))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Translates an unflagged JavaScript pattern into RE2 syntax with the same
 * matches. The two grammars read many constructs differently: `.` and `\s`
 * cover different characters, `\u{41}` and `\x{41}` are repeated literals in
 * JavaScript but code points in RE2, `\A`, `\p`, or `\k` are literal letters
 * in JavaScript but operators in RE2, `[]` and `[^]` mean "nothing" and
 * "anything", a `-` next to a class escape such as `[\s-a]` is literal,
 * `a{01}` is a repeat, `\uD83D\uDE00` is one astral character, and group
 * names allow characters RE2 rejects (named groups become non-capturing, as
 * callers only test for a match).
 * Throws for what RE2 cannot express: backreferences (numbered or named),
 * legacy octal escapes, `\S` inside a class (except in a class that also
 * lists `\s`, which is universal and emitted whole), repeat counts above
 * 1000, scoped modifier groups, and escaped surrogates that are lone, inside
 * a class, or quantified as a pair.
 */
function toRe2PayloadFilterSyntax(source: string): string {
  const namedGroups = hasNamedGroup(source);
  let out = '';
  let inClass = false;
  // A class body is buffered until its `]`: RE2 has no `\S` with
  // JavaScript's meaning inside a class, so a class that lists both `\s` and
  // `\S` is emitted whole as the universal class (negated: empty), and one
  // that lists `\S` without `\s` cannot be expressed at all.
  let classNegated = false;
  let classOut = '';
  let classHasSpace = false;
  let classHasNonSpace = false;
  // Class state as JavaScript parses it. `rangeDash`: the last `-` was a
  // range operator, so the next atom is its end. `canStartRange`: the last
  // atom was not a range end, so a following `-` is an operator.
  // `afterClassEscape`: the last atom was `\d`-style, which RE2 cannot use
  // as a range endpoint, so JavaScript's literal reading must be spelled out.
  let rangeDash = false;
  let rangeFromClassEscape = false;
  let canStartRange = false;
  let afterClassEscape = false;
  // A range `-` after an ordinary atom is held back until its end is known,
  // so turning it literal never rewrites `out` (which would be quadratic).
  const rangeEndPrefix = (isClassEscape: boolean): string => {
    if (!rangeDash || rangeFromClassEscape) return '';
    return isClassEscape ? '\\-' : '-';
  };
  const endClassAtom = (isClassEscape: boolean) => {
    canStartRange = !rangeDash;
    rangeDash = false;
    afterClassEscape = isClassEscape;
  };
  const closeClass = () => {
    inClass = false;
    if (classHasSpace && classHasNonSpace) {
      out += classNegated ? JS_NOTHING : JS_ANY;
    } else if (classHasNonSpace) {
      throw unsupportedPayloadFilter();
    } else {
      out += `${classNegated ? '[^' : '['}${classOut}]`;
    }
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source.charAt(i);
    if (ch === '\\') {
      i++;
      const next = source.charAt(i);
      if (inClass && CLASS_ESCAPES.has(next)) {
        if (next === 'S') {
          classHasNonSpace = true;
        } else {
          if (next === 's') classHasSpace = true;
          // A range end that is a class escape makes the `-` literal.
          classOut += rangeEndPrefix(true);
          classOut += next === 's' ? JS_SPACE_CLASS_BODY : `\\${next}`;
        }
        endClassAtom(true);
        continue;
      }
      const twoHex = source.slice(i + 1, i + 3);
      const fourHex = source.slice(i + 1, i + 5);
      const control = source.charAt(i + 1);
      let atom: string;
      if (next === 's') {
        atom = `[${JS_SPACE_CLASS_BODY}]`;
      } else if (next === 'S') {
        atom = `[^${JS_SPACE_CLASS_BODY}]`;
      } else if ('dDwWnrtvf'.includes(next) && next !== '') {
        atom = `\\${next}`;
      } else if (next === 'b' || next === 'B') {
        // In a class, `\b` is backspace and `\B` is the letter.
        if (inClass) atom = next === 'b' ? '\\x{8}' : 'B';
        else atom = `\\${next}`;
      } else if (next === '0' && !/[0-9]/.test(source.charAt(i + 1))) {
        atom = '\\x{0}';
      } else if (/[0-9]/.test(next)) {
        throw unsupportedPayloadFilter();
      } else if (next === 'c') {
        if (/[A-Za-z]/.test(control) || (inClass && /[0-9_]/.test(control))) {
          atom = codePointEscape(control.charCodeAt(0) % 32);
          i++;
        } else {
          // `\c` without a control letter is a literal backslash, and the
          // `c` is read again as an ordinary character.
          atom = '\\\\';
          i--;
        }
      } else if (next === 'x' && /^[0-9A-Fa-f]{2}$/.test(twoHex)) {
        atom = codePointEscape(parseInt(twoHex, 16));
        i += 2;
      } else if (next === 'u' && /^[0-9A-Fa-f]{4}$/.test(fourHex)) {
        const unit = parseInt(fourHex, 16);
        i += 4;
        if (unit >= 0xd800 && unit <= 0xdfff) {
          // RE2 matches code points, so only a whole pair can match the
          // astral character JavaScript sees as two code units.
          const low = LOW_SURROGATE_ESCAPE.exec(source.slice(i + 1));
          if (
            inClass ||
            unit >= 0xdc00 ||
            !low?.[1] ||
            isQuantifierAt(source, i + 7)
          ) {
            throw unsupportedPayloadFilter();
          }
          atom = codePointEscape(
            0x10000 + (unit - 0xd800) * 0x400 + (parseInt(low[1], 16) - 0xdc00)
          );
          i += 6;
        } else {
          atom = codePointEscape(unit);
        }
      } else if (next === 'k' && namedGroups) {
        throw unsupportedPayloadFilter();
      } else if (/[A-Za-z]/.test(next)) {
        atom = next;
      } else if (ASCII_PUNCTUATION.test(next)) {
        atom = `\\${next}`;
      } else {
        atom = next;
      }
      if (inClass) {
        classOut += rangeEndPrefix(false) + atom;
        endClassAtom(false);
      } else {
        out += atom;
      }
    } else if (inClass) {
      if (ch === ']') {
        closeClass();
      } else if (
        ch === '-' &&
        canStartRange &&
        i + 1 < source.length &&
        source.charAt(i + 1) !== ']'
      ) {
        if (afterClassEscape) classOut += '\\-';
        rangeDash = true;
        rangeFromClassEscape = afterClassEscape;
        canStartRange = false;
      } else {
        classOut += rangeEndPrefix(false);
        classOut += ch === '[' || ch === '-' ? `\\${ch}` : ch;
        endClassAtom(false);
      }
    } else if (ch === '[') {
      const negated = source.charAt(i + 1) === '^';
      const emptyEnd = emptyClassEnd(source, i);
      if (emptyEnd !== undefined) {
        out += negated ? JS_ANY : JS_NOTHING;
        i = emptyEnd;
      } else {
        if (negated) i++;
        inClass = true;
        classNegated = negated;
        classOut = '';
        classHasSpace = false;
        classHasNonSpace = false;
        rangeDash = false;
        canStartRange = false;
        afterClassEscape = false;
      }
    } else if (
      source.startsWith('(?', i) &&
      /[ims-]/.test(source.charAt(i + 2))
    ) {
      // Scoped modifiers such as `(?s:...)`: RE2's i, m, and s flags do not
      // match JavaScript's case folding, line terminators, or dot.
      throw unsupportedPayloadFilter();
    } else if (
      source.startsWith('(?<', i) &&
      !['=', '!'].includes(source.charAt(i + 3))
    ) {
      out += '(?:';
      i = source.indexOf('>', i);
    } else if (ch === '{' && COUNTED_REPEAT.test(source.slice(i))) {
      const [repeat, min, comma, max] = COUNTED_REPEAT.exec(
        source.slice(i)
      ) ?? [''];
      // RE2 reads `{01}` as literal text and refuses counts above 1000.
      const counts = [min, max].filter(Boolean).map(Number);
      if (counts.some((count) => count > MAX_RE2_REPEAT)) {
        throw unsupportedPayloadFilter();
      }
      out += `{${Number(min)}${comma ?? ''}${max ? Number(max) : ''}}`;
      i += repeat.length - 1;
    } else {
      out += ch === '.' ? JS_DOT : ch;
    }
  }
  return out;
}

/**
 * Compiles a webhook `triggerConfig.payloadRegex` so `test` runs in time
 * linear in the delivery body: a backtracking `RegExp` lets a pattern like
 * `(a+)+$` stall the receiver for minutes on a few dozen bytes. Matching
 * keeps the unflagged JavaScript semantics filters were written against; RE2
 * just cannot express lookarounds or backreferences, so those throw, as does
 * anything that is not a valid JavaScript pattern (every client still checks
 * filters with `RegExp`). Every place that validates or evaluates a payload
 * filter must compile it here so they agree on what is accepted. Failures are
 * pattern-free `MetaError`s; the underlying error is dropped because its
 * message quotes the pattern.
 */
export function compileWebhookPayloadFilter(source: string): RE2JS {
  try {
    // Compiling (never executing) a RegExp is not exposed to backtracking.
    void new RegExp(source);
  } catch (error) {
    // Dropped on purpose: the SyntaxError quotes the tenant's pattern.
    void error;
    throw payloadFilterError('invalid');
  }
  const re2Source = toRe2PayloadFilterSyntax(source);
  try {
    return RE2JS.compile(re2Source);
  } catch (error) {
    // Dropped on purpose: RE2JS errors quote the pattern.
    void error;
    throw payloadFilterError('invalid');
  }
}

/**
 * Whether `compileWebhookPayloadFilter` accepts `source`, for a validator
 * that answers with its own error (the API's 400, the form's inline message,
 * the CLI's pre-request refusal) and has no use for the compiled filter.
 */
export function isCompilableWebhookPayloadFilter(source: string): boolean {
  try {
    compileWebhookPayloadFilter(source);
    return true;
  } catch (error) {
    if (isPayloadFilterError(error)) return false;
    throw error;
  }
}
